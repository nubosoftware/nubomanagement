"use strict";

/**
 * core.Apps: the app catalog API that management gives plugins (getCoreModule() in plugin.js).
 * Web apps are built by the mobile module (buildWebApp / getWebAppJob); assignment and removal use the same
 * ControlPanel helpers as the admin API. Every function returns a promise and rejects with an Error whose
 * message is safe to log or show (no DB or docker details).
 *
 * Known behaviour of the helpers (SysAid 13793, S4):
 * - deleteAppsFromGroupsInternal needs an adDomain array, one entry per group;
 * - deleteAppFromDB refuses (status 2) while the app is still assigned, but still rebuilds the org image
 *   (except for web apps), so removeApp unassigns from the given groups first.
 */

const PACKAGE_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const MAX_NAME = 255;
// same email rule as ControlPanel/addProfile.js (EMAIL_SIZE there is also 255)
/** C0 controls and DEL: never part of an email Nubo stores. */
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
// same rule as the mobile module's buildWebApp: the org name ends up in file paths and build arguments
const DOMAIN_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,253}$/;

function defaultDeps() {
    const Common = require('./common.js');
    return {
        logger: Common.getLogger(__filename),
        getMobile: () => Common.getMobile(),
        addAppsToGroups: (...a) => require('./ControlPanel/installApps.js').addAppsToGroups(...a),
        deleteAppsFromGroupsInternal: (...a) => require('./ControlPanel/deleteApps.js').deleteAppsFromGroupsInternal(...a),
        // (emails, packageNames, domain, callback): the admin API's per-user uninstall, for private apps
        deleteAppFromProfilesInternal: (emails, pkgs, domain, cb) => require('./ControlPanel/deleteAppFromProfiles.js')
            .deleteAppFromProfilesInternal(emails, pkgs, domain, require('./ControlPanel/addAppsToProfiles.js').IS_PRIVATE_APP_TRUE, cb),
        // DB-only: user_apps rows of these emails for this package in this org
        deleteUserAppRows: (emails, pkg, domain) => Common.db.UserApps.destroy({ where: { email: emails, packagename: pkg, maindomain: domain } }),
        // org domain of a user, or null when there is no such user
        getUserDomain: (email) => new Promise((resolve) => require('./user.js').getUserDomain(email, resolve)),
        deleteAppFromDB: (...a) => require('./ControlPanel/deleteApp.js').deleteAppFromDB(...a),
    };
}

function invalid(what) {
    return new Error(`invalid ${what}`);
}

function checkName(value, what) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NAME) throw invalid(what);
    return value;
}

function checkDomain(value) {
    if (typeof value !== 'string' || !DOMAIN_RE.test(value) || value.includes('..')) throw invalid("maindomain");
    return value;
}

function checkPackageName(value) {
    if (typeof value !== 'string' || value.length > MAX_NAME || !PACKAGE_RE.test(value)) throw invalid("packageName");
    return value;
}

/**
 * emails: array (may be empty) of 1-255 character strings without control characters. Not an address syntax check: the
 * values are user_apps emails (synced, IDN, no TLD, ...) used only as bound DB parameters and helper inputs, and one odd
 * value must never block the whole call.
 */
function checkEmails(emails) {
    if (!Array.isArray(emails)) throw invalid("emails");
    for (const e of emails) {
        if (typeof e !== 'string' || e.length === 0 || e.length > MAX_NAME || CONTROL_RE.test(e)) throw invalid("emails");
    }
    return emails.slice();
}

/** groups: non-empty array of names; adDomain: one string for all groups (default "") or an array, one per group. */
function checkGroups(groups, adDomain) {
    if (!Array.isArray(groups) || groups.length === 0) throw invalid("groups");
    for (const g of groups) checkName(g, "groups");
    let adDomains;
    if (Array.isArray(adDomain)) {
        if (adDomain.length !== groups.length || adDomain.some(a => typeof a !== 'string' || a.length > MAX_NAME)) {
            throw invalid("adDomain");
        }
        adDomains = adDomain.slice();
    } else {
        const a = adDomain === undefined || adDomain === null ? "" : adDomain;
        if (typeof a !== 'string' || a.length > MAX_NAME) throw invalid("adDomain");
        adDomains = groups.map(() => a);
    }
    return { groups: groups.slice(), adDomains };
}

function createApps(injected) {
    let cached;
    const deps = () => injected || (cached = cached || defaultDeps());

    function getMobile() {
        try {
            return deps().getMobile();
        } catch (e) {
            return undefined;
        }
    }

    /**
     * Build a web app in an org (the URL-launcher pipeline: APK build, then the org image rebuild).
     * @param {{maindomain: string, adminEmail: string, appURL: string, appName: string, ssoURL?: string,
     *          iconPngBase64?: string, orientation?: string, gradleImage?: string, buildFlavor?: string,
     *          fromWebOnly?: boolean}} opts
     *        gradleImage = the URL-launcher image and buildFlavor = the gradle product flavor
     *        (/^[A-Z][A-Za-z0-9]{0,31}$/, built as assemble<Flavor>Release) for this build only; each defaults to
     *        the URLLauncher setting. The mobile module validates both.
     *        fromWebOnly = the app is registered with registerWebOnlyApp and now gets the APK too: its assigned
     *        users' devices get it, and a failed build leaves the app web-only.
     * @returns {Promise<{packageName: string, jobId: string}>} once the build is accepted, not finished
     */
    async function registerWebApp(opts) {
        const mobile = getMobile();
        if (!mobile || typeof mobile.buildWebApp !== 'function') throw new Error("web apps are not available (no mobile module)");
        if (!opts || typeof opts !== 'object') throw invalid("options");
        const o = opts;
        checkDomain(o.maindomain);
        const picked = {
            maindomain: o.maindomain, adminEmail: o.adminEmail, appURL: o.appURL, appName: o.appName,
            ssoURL: o.ssoURL, iconPngBase64: o.iconPngBase64, orientation: o.orientation, gradleImage: o.gradleImage,
            buildFlavor: o.buildFlavor,
        };
        if (o.fromWebOnly !== undefined) picked.fromWebOnly = o.fromWebOnly;
        try {
            const r = await mobile.buildWebApp(picked);
            return { packageName: r.packageName, jobId: r.jobId };
        } catch (e) {
            if (e instanceof Error) throw e; // the mobile module's errors are safe messages
            deps().logger.error(`registerWebApp: ${e}`);
            throw new Error("web app build failed");
        }
    }

    /**
     * Register a web app that runs only in the web portal: assigned like any app, with no APK and no org image. An
     * app that has an APK loses it (devices and org image).
     * @param {{maindomain: string, adminEmail: string, appURL: string, appName: string}} opts
     * @returns {Promise<{packageName: string}>} rejects with "build in progress" while an APK build of the app runs
     */
    async function registerWebOnlyApp(opts) {
        const mobile = getMobile();
        if (!mobile || typeof mobile.registerWebOnlyApp !== 'function') throw new Error("web-only apps are not available");
        if (!opts || typeof opts !== 'object') throw invalid("options");
        const { maindomain, adminEmail, appURL, appName } = opts;
        checkDomain(maindomain);
        try {
            const r = await mobile.registerWebOnlyApp({ maindomain, adminEmail, appURL, appName });
            return { packageName: r.packageName };
        } catch (e) {
            if (e instanceof Error) throw e; // the mobile module's errors are safe messages
            deps().logger.error(`registerWebOnlyApp: ${e}`);
            throw new Error("web app registration failed");
        }
    }

    /**
     * Progress of a web-app build. Never rejects.
     * @returns {Promise<{status: string, packageName?: string, error?: string}>} status "unknown" for unknown ids
     */
    async function webAppJob(jobId) {
        const mobile = getMobile();
        if (!mobile || typeof mobile.getWebAppJob !== 'function') return { status: "unknown" };
        try {
            return mobile.getWebAppJob(jobId) || { status: "unknown" };
        } catch (e) {
            return { status: "unknown" };
        }
    }

    /** Assign an app to groups (group_apps, and the apps of their users). */
    async function assignToGroups({ maindomain, packageName, groups, adDomain } = {}) {
        checkDomain(maindomain);
        checkPackageName(packageName);
        const g = checkGroups(groups, adDomain);
        await new Promise((resolve, reject) => {
            deps().addAppsToGroups(maindomain, g.adDomains, g.groups, [packageName], 0, (err) => {
                if (err) {
                    deps().logger.error(`assignToGroups ${packageName}: ${err}`);
                    reject(new Error("could not assign the app to the groups"));
                } else {
                    resolve();
                }
            });
        });
    }

    /** Unassign an app from groups. */
    async function unassignFromGroups({ maindomain, packageName, groups, adDomain } = {}) {
        checkDomain(maindomain);
        checkPackageName(packageName);
        const g = checkGroups(groups, adDomain);
        await new Promise((resolve, reject) => {
            deps().deleteAppsFromGroupsInternal(g.groups, g.adDomains, [packageName], maindomain, 0, (err) => {
                if (err) {
                    deps().logger.error(`unassignFromGroups ${packageName}: ${err}`);
                    reject(new Error("could not unassign the app from the groups"));
                } else {
                    resolve();
                }
            });
        });
    }

    /**
     * Unassign an app from users (user_apps, the per-user assignment the console's Profiles tab edits). Two paths,
     * by who the email is:
     * - a user of `maindomain`: the admin API's own per-user uninstall, so the user's devices follow;
     * - anyone else (no users row, or a user of another org): only their user_apps rows for this package and this
     *   org are deleted (stale rows must not block removing the app). No device step: the helper looks activations
     *   up by email only, so another org's devices are never touched.
     * Users without the app are a no-op. Not atomic: it stops at the first failure and earlier users stay
     * unassigned; it is safe to retry the whole call.
     */
    async function unassignFromUsers({ maindomain, packageName, emails } = {}) {
        checkDomain(maindomain);
        checkPackageName(packageName);
        const list = Array.from(new Set(checkEmails(emails)));
        if (list.length === 0) return;
        const fail = (e, what) => {
            deps().logger.error(`unassignFromUsers ${packageName}: ${what}: ${e}`);
            return new Error("could not unassign the app from the users");
        };
        const members = [];
        const others = [];
        for (const email of list) {
            let org = null;
            try {
                org = await deps().getUserDomain(email);
            } catch (e) {
                throw fail(e, "user lookup failed");
            }
            (org === maindomain ? members : others).push(email);
        }
        if (others.length) {
            try {
                await deps().deleteUserAppRows(others, packageName, maindomain);
            } catch (e) {
                throw fail(e, "row delete failed");
            }
        }
        if (members.length) {
            await new Promise((resolve, reject) => {
                deps().deleteAppFromProfilesInternal(members, [packageName], maindomain, (err) => {
                    if (err) reject(fail(err, "uninstall failed"));
                    else resolve();
                });
            });
        }
    }

    /**
     * Remove an app from the org catalog and rebuild the org image (except for web apps). Unassigns it from `groups` first, because
     * the delete refuses an app that is still assigned. Resolves once the app is deleted.
     */
    async function removeApp({ maindomain, packageName, groups, adDomain } = {}) {
        checkDomain(maindomain);
        checkPackageName(packageName);
        if (groups !== undefined && groups !== null && !Array.isArray(groups)) throw invalid("groups");
        if (groups && groups.length) {
            await unassignFromGroups({ maindomain, packageName, groups, adDomain });
        }
        await new Promise((resolve, reject) => {
            deps().deleteAppFromDB(packageName, maindomain, true, (err, status) => {
                if (err) {
                    deps().logger.error(`removeApp ${packageName}: ${err}`);
                    reject(new Error("could not remove the app"));
                } else if (status != 1) {
                    reject(new Error("app is still assigned to users/groups or was not found"));
                } else {
                    resolve();
                }
            });
        });
    }

    return { registerWebApp, registerWebOnlyApp, webAppJob, assignToGroups, unassignFromGroups, unassignFromUsers, removeApp };
}

module.exports = createApps();
module.exports.createApps = createApps;
