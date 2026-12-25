"use strict";

/**
 * App types of the catalog (apps.apptype): "apk" (Android app in the VMI), "deb" (desktop app), null (old rows,
 * handled as an apk) and "web" (runs only in the web portal: nothing to install on a device or in the org image).
 */

const APP_TYPE_WEB = "web";

/** Groups {packagename, apptype} rows by type, in first-seen order: [{appType, packageNames}]. A null type is its own group. */
function groupByType(rows) {
    const groups = new Map();
    for (const { packagename, apptype } of rows) {
        const appType = apptype ?? null;
        if (!groups.has(appType)) {
            groups.set(appType, { appType, packageNames: [] });
        }
        groups.get(appType).packageNames.push(packagename);
    }
    return [...groups.values()];
}

/** Whether (un)assigning an app of this type must reach the user's devices. */
function needsDeviceStep(appType) {
    return appType !== APP_TYPE_WEB;
}

/** Whether an app of this type is part of the org's Android image. */
function needsImageRebuild(appType) {
    return appType !== APP_TYPE_WEB;
}

/** packageNames without the ones whose {packagename, apptype} row is a web app. Packages without a row are kept. */
function installablePackages(packageNames, rows) {
    const web = new Set(rows.filter(row => row.apptype === APP_TYPE_WEB).map(row => row.packagename));
    return packageNames.filter(packageName => !web.has(packageName));
}

module.exports = {
    APP_TYPE_WEB,
    groupByType,
    needsDeviceStep,
    needsImageRebuild,
    installablePackages,
};
