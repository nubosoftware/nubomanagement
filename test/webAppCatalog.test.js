"use strict";

/**
 * Apps of type `web` in the catalog flows: assigned like any app, but no device step and no org image rebuild.
 * The real ControlPanel files and userUtils.js run against an in-memory DB; common.js and the other siblings are
 * stubbed in require.cache.
 *
 * Run with:  node --test test/webAppCatalog.test.js
 */

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const DOMAIN = "test.example";
const USER = `u1@${DOMAIN}`;
let calls, tables, failAppsQuery;

const matches = (row, where) => Object.entries(where).every(([k, v]) => Array.isArray(v) ? v.includes(row[k]) : row[k] === v);
const table = (name) => ({
    findAll: async ({ attributes, where }) => {
        if (name === "Apps") {
            calls.push(["Apps.findAll", attributes]);
            if (failAppsQuery) throw new Error("db down");
        }
        return tables[name].filter(r => matches(r, where));
    },
    findOne: async ({ where }) => tables[name].find(r => matches(r, where)) || null,
    create: async (r) => { tables[name].push(r); },
    upsert: async (r) => { tables[name].push(r); },
    destroy: async ({ where }) => { tables[name] = tables[name].filter(r => !matches(r, where)); },
});

// as in common.js
Promise.prototype.complete = function (cb) {
    this.then(r => cb(null, r)).catch(err => cb(err, null));
};

const logger = { info() {}, debug() {}, warn() {}, error() {} };
const locks = new Set();
const Common = {
    getLogger: () => logger,
    logger,
    platformType: "docker",
    isMobile: () => true,
    isDesktop: () => false,
    redisClient: {
        setnx: (k, v, cb) => { const free = !locks.has(k); locks.add(k); setImmediate(cb, null, free ? 1 : 0); },
        del: (k, cb) => setImmediate(cb, null, locks.delete(k) ? 1 : 0),
    },
    db: Object.fromEntries(["Apps", "UserApps", "GroupApps", "UserGroups", "Groups", "User", "Activation", "DeviceApps"].map(n => [n, table(n)])),
    getMobile: () => ({
        apksDocker: {
            addRemoveAppsForDevices: async (devices, email, pkgs, domain, install) => { calls.push(["device", pkgs, install, devices]); },
        },
        appMgmt: { deleteAppFromDomain: async (domain, pkg) => { calls.push(["rebuild", domain, pkg]); } },
    }),
};

function stub(file, exports) {
    const id = path.join(__dirname, "..", "src", file);
    require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("common.js", Common);
stub("session.js", {});
stub("settings.js", {});
stub("platform.js", {});
stub("http.js", {});
stub("ThreadedLogger.js", {});
stub("commonUtils.js", {});
stub("ControlPanel/addAdmins.js", {});
stub("user.js", { getUserDomain: (email, cb) => cb(DOMAIN) });
stub("eventLog.js", { EV_CONST: {}, createEvent: (type, caller, domain, info, level, cb) => { calls.push(["event", info]); cb(null); } });

const { addAppsToProfilesInternal, checkAppsInTable } = require("../src/ControlPanel/addAppsToProfiles");
const { deleteAppFromProfilesInternal } = require("../src/ControlPanel/deleteAppFromProfiles");
const { deleteAppFromDB } = require("../src/ControlPanel/deleteApp");
const { addAppsToGroups } = require("../src/ControlPanel/installApps");
const { getAppListForUser, enableNewDeviceApps } = require("../src/userUtils");

const app = (packagename, apptype) => ({ packagename, apptype, maindomain: DOMAIN, filename: `${packagename}.apk` });
const userApp = (packagename) => ({ email: USER, packagename, maindomain: DOMAIN, private: 1, auto_install: 1 });
const assigned = () => tables.UserApps.map(r => r.packagename);
const of = (name) => calls.filter(c => c[0] === name);

beforeEach(() => {
    calls = [];
    failAppsQuery = false;
    locks.clear();
    tables = {
        // not in the order the tests ask for them
        Apps: [app("web1", "web"), app("deb1", "deb"), app("apk2", "apk"), app("apk1", "apk"), app("old1", null)],
        UserApps: [], GroupApps: [], DeviceApps: [],
        UserGroups: [{ groupname: "g", email: USER, maindomain: DOMAIN }],
        Groups: [{ groupname: "g", addomain: "" }],
        User: [{ email: USER }],
        Activation: [{ email: USER, deviceid: "dev1" }],
    };
    // the devices query uses Op.or: one device is enough here
    Common.db.Activation.findAll = async () => { calls.push(["devices"]); return tables.Activation; };
});

/** Calls fn(...args, cb), waits for late second callbacks, and returns the arguments of the only callback. */
async function once(fn, ...args) {
    const got = [];
    await new Promise((resolve) => fn(...args, (...a) => { got.push(a); resolve(); }));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(got.length, 1, "callback fires exactly once");
    return got[0];
}

test("assign: a mixed list reaches user_apps for every package, the device step only for the non-web ones", async () => {
    const [err] = await once(addAppsToProfilesInternal, DOMAIN, USER, ["apk1", "web1", "apk2"], 1, 0);
    assert.ok(!err);
    assert.deepEqual(assigned().sort(), ["apk1", "apk2", "web1"]);
    assert.deepEqual(of("device"), [["device", ["apk1", "apk2"], true, ["dev1"]]]);
    assert.equal(of("devices").length, 1, "no device lookup for the web group");
    assert.equal(of("event").length, 3);
    assert.equal(locks.size, 0, "locks released");
});

test("assign: packages of one type go in one call, in the order asked for", async () => {
    await once(addAppsToProfilesInternal, DOMAIN, USER, ["apk1", "apk2"], 1, 0);
    assert.deepEqual(of("device"), [["device", ["apk1", "apk2"], true, ["dev1"]]]);
    assert.deepEqual(assigned(), ["apk1", "apk2"]);
});

test("assign: a null type keeps its device step", async () => {
    await once(addAppsToProfilesInternal, DOMAIN, USER, "old1", 1, 0);
    assert.deepEqual(of("device"), [["device", ["old1"], true, ["dev1"]]]);
});

test("assign: a missing package assigns nothing and calls back without an error, as before", async () => {
    const args = await once(addAppsToProfilesInternal, DOMAIN, USER, ["apk1", "nope"], 1, 0);
    assert.deepEqual(args, []);
    assert.deepEqual(assigned(), []);
    assert.equal(of("device").length, 0);
});

test("assign to a group: a mixed list with a missing package assigns the ones that exist", async () => {
    const [err, status, users] = await once(addAppsToGroups, DOMAIN, [""], ["g"], ["apk1", "web1", "nope"], 0);
    assert.ok(!err);
    assert.deepEqual([status, users], [1, 1]);
    assert.deepEqual(tables.GroupApps.map(r => r.packagename).sort(), ["apk1", "web1"]);
    assert.deepEqual(assigned().sort(), ["apk1", "web1"]);
    assert.deepEqual(of("device"), [["device", ["apk1"], true, ["dev1"]]]);
});

test("unassign: a mixed list leaves user_apps, the device step only for the non-web ones", async () => {
    tables.UserApps = [userApp("apk1"), userApp("web1")];
    const [err] = await once(deleteAppFromProfilesInternal, [USER], ["web1", "apk1"], DOMAIN, 1);
    assert.ok(!err);
    assert.deepEqual(assigned(), []);
    assert.deepEqual(of("device"), [["device", ["apk1"], false, ["dev1"]]]);
});

test("an empty package list calls back once and does nothing", async () => {
    const [addErr] = await once(addAppsToProfilesInternal, DOMAIN, USER, [], 1, 0);
    const [delErr] = await once(deleteAppFromProfilesInternal, [USER], [], DOMAIN, 1);
    assert.ok(!addErr && !delErr);
    assert.equal(of("device").length, 0);
});

test("checkAppsInTable: groups in the order asked for; missing packages keep their error arguments", async () => {
    assert.deepEqual(await once(checkAppsInTable, ["apk1", "web1", "APK2"], DOMAIN),
        ['App ["APK2"] not found', ["APK2"], ["web1", "apk1"]]);
    assert.deepEqual(await once(checkAppsInTable, ["apk1", "web1", "apk2"], DOMAIN),
        [null, [{ appType: "apk", packageNames: ["apk1", "apk2"] }, { appType: "web", packageNames: ["web1"] }]]);
    assert.deepEqual(await once(checkAppsInTable, null, DOMAIN), [null, []]);
});

test("checkAppsInTable: a name that differs from the row only in case (MySQL matches it) keeps the caller's spelling", async () => {
    const { findAll } = Common.db.Apps;
    Common.db.Apps.findAll = async () => [app("web1", "web")];
    try {
        assert.deepEqual(await once(checkAppsInTable, ["Web1"], DOMAIN), [null, [{ appType: "web", packageNames: ["Web1"] }]]);
    } finally { Common.db.Apps.findAll = findAll; }
});

test("delete: no image rebuild for a web app, one for an apk or an untyped app; status 1", async () => {
    for (const pkg of ["web1", "apk1", "old1"]) {
        const [err, status] = await once(deleteAppFromDB, pkg, DOMAIN, true);
        assert.ok(!err);
        assert.equal(status, 1);
        assert.ok(!tables.Apps.some(r => r.packagename === pkg));
    }
    assert.deepEqual(of("rebuild"), [["rebuild", DOMAIN, "apk1"], ["rebuild", DOMAIN, "old1"]]);
});

test("delete refused (still assigned): status 2; the image is rebuilt for an apk as before, never for a web app", async () => {
    tables.UserApps = [userApp("web1"), userApp("apk1")];
    for (const pkg of ["web1", "apk1"]) {
        assert.equal((await once(deleteAppFromDB, pkg, DOMAIN, true))[1], 2);
        assert.ok(tables.Apps.some(r => r.packagename === pkg));
    }
    assert.deepEqual(of("rebuild"), [["rebuild", DOMAIN, "apk1"]]);
});

test("delete refused without a rebuild makes no extra query", async () => {
    tables.GroupApps = [{ packagename: "apk1", maindomain: DOMAIN }];
    assert.equal((await once(deleteAppFromDB, "apk1", DOMAIN, false))[1], 2);
    assert.equal(calls.length, 0);
});

test("getAppListForUser leaves out web apps and keeps packages without a row", async () => {
    tables.UserApps = ["norow", "web1", "apk1", "old1"].map(userApp);
    assert.deepEqual(await once(getAppListForUser, USER, DOMAIN), [null, ["norow", "apk1", "old1"]]);
    failAppsQuery = true;
    assert.deepEqual(await once(getAppListForUser, USER, DOMAIN), ["Internal error: "]);
});

test("a new device gets the user's apps except the web ones", async () => {
    tables.UserApps = ["web1", "apk1", "old1", "norow"].map(userApp);
    const [err] = await once(enableNewDeviceApps, USER, "dev2", 1, 1);
    assert.ok(!err);
    assert.deepEqual(tables.DeviceApps.map(r => [r.packagename, r.filename, r.installed]), [["apk1", "apk1.apk", 0], ["old1", "old1.apk", 0]]);
});
