"use strict";

/**
 * Device ids of the web portal's browsers (SysAid 13793): exactly "portal-" + a lowercase UUID
 * (crypto.randomUUID()). The exact format matters: a client-chosen id like "portal-web-x" would otherwise be taken
 * for the web client (ids containing "web"), which skips checks.
 */
const PORTAL_DEVICE_ID_RE = /^portal-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * @param {*} deviceId
 * @returns {boolean} whether deviceId is a web portal browser's id
 */
function isPortalDeviceId(deviceId) {
    return typeof deviceId === "string" && PORTAL_DEVICE_ID_RE.test(deviceId);
}

/**
 * Whether /validate skips the Common.minPlayerVersion check for this device: the web client (ids containing "web",
 * as before) and the web portal, which is served by this server with a fixed playerVersion.
 * @param {string} deviceId
 * @returns {boolean}
 */
function exemptFromMinPlayerVersion(deviceId) {
    return (typeof deviceId === "string" && deviceId.includes("web")) || isPortalDeviceId(deviceId);
}

module.exports = {
    PORTAL_DEVICE_ID_RE,
    isPortalDeviceId,
    exemptFromMinPlayerVersion,
};
