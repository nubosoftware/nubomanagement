"use strict";

/**
 * Tests for the device-approval texts of portal browsers (SysAid 13793): a portal device id ("portal-" + lowercase UUID) gets the
 * desktop (browser) email/push texts whatever Common.isDesktop() says; every other device keeps today's choice.
 *
 * Run with:  node --test --test-force-exit test/webPortalApproval.test.js
 */

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const Common = require("../src/common.js");
const activateDevice = require("../src/activateDevice.js");

before(async () => {
    Common.fs.watchFile = () => {};
    await Common.initPromise.catch(() => {});
});

function withDesktop(value, fn) {
    const saved = Common.isDesktop;
    Common.isDesktop = () => value;
    try {
        fn();
    } finally {
        Common.isDesktop = saved;
    }
}

const PORTAL_ID = "portal-3f2a9c10-1b2c-4d5e-8f90-a1b2c3d4e5f6";

test("useDesktopTexts: portal device ids use the desktop texts on a mobile-only server", () => {
    withDesktop(false, () => {
        assert.equal(activateDevice.useDesktopTexts(PORTAL_ID), true);
        assert.equal(activateDevice.useDesktopTexts("portal-3f2a9c"), false, "format is exact");
        assert.equal(activateDevice.useDesktopTexts(PORTAL_ID.toUpperCase()), false, "format is exact");
        assert.equal(activateDevice.useDesktopTexts("PORTAL-x"), false, "prefix is exact");
        assert.equal(activateDevice.useDesktopTexts("abcportal-x"), false);
        assert.equal(activateDevice.useDesktopTexts("358240051111110"), false);
        assert.equal(activateDevice.useDesktopTexts(undefined), false);
    });
});

test("useDesktopTexts: unchanged on a desktop server (every device gets the desktop texts)", () => {
    withDesktop(true, () => {
        assert.equal(activateDevice.useDesktopTexts(PORTAL_ID), true);
        assert.equal(activateDevice.useDesktopTexts("358240051111110"), true);
    });
});
