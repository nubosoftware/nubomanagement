"use strict";

/**
 * Tests for the web portal's device id format (SysAid 13793): exactly "portal-" + a lowercase UUID. The portal is
 * served by this server, so its fixed playerVersion is exempt from Common.minPlayerVersion; nothing else is.
 *
 * Run with:  node --test test/portalDevice.test.js
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isPortalDeviceId, exemptFromMinPlayerVersion, PORTAL_DEVICE_ID_RE } = require("../src/portalDevice.js");

const UUID = "3f2a9c10-1b2c-4d5e-8f90-a1b2c3d4e5f6";

test("isPortalDeviceId: exactly portal- + lowercase uuid", () => {
    assert.equal(isPortalDeviceId(`portal-${UUID}`), true);
    assert.ok(PORTAL_DEVICE_ID_RE instanceof RegExp);
});

test("isPortalDeviceId: refuses anything else", () => {
    for (const id of [
        "portal-3f2a9c",
        `portal-${UUID.toUpperCase()}`,
        `PORTAL-${UUID}`,
        `portal-${UUID}x`,
        `portal-${UUID}-web`,
        `xportal-${UUID}`,
        `portal-web-${UUID}`,
        "portal-web-x",
        `portal-${UUID}\n`,
        "",
        undefined,
        null,
        42,
    ]) {
        assert.equal(isPortalDeviceId(id), false, JSON.stringify(id));
    }
});

test("exemptFromMinPlayerVersion: web ids (as before) and exact portal ids", () => {
    assert.equal(exemptFromMinPlayerVersion("web_abc"), true, "web client unchanged");
    assert.equal(exemptFromMinPlayerVersion(`portal-${UUID}`), true);
    assert.equal(exemptFromMinPlayerVersion("portal-3f2a9c"), false);
    assert.equal(exemptFromMinPlayerVersion(`portal-${UUID.toUpperCase()}`), false);
    assert.equal(exemptFromMinPlayerVersion("358240051111110"), false);
});
