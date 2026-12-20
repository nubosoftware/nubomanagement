"use strict";

/**
 * Tests for the device-approval texts of portal browsers (SysAid 13793): a device id starting with "portal-" gets the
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

test("useDesktopTexts: portal- device ids use the desktop texts on a mobile-only server", () => {
    withDesktop(false, () => {
        assert.equal(activateDevice.useDesktopTexts("portal-3f2a9c"), true);
        assert.equal(activateDevice.useDesktopTexts("PORTAL-x"), false, "prefix is exact");
        assert.equal(activateDevice.useDesktopTexts("abcportal-x"), false);
        assert.equal(activateDevice.useDesktopTexts("358240051111110"), false);
        assert.equal(activateDevice.useDesktopTexts(undefined), false);
    });
});

test("useDesktopTexts: unchanged on a desktop server (every device gets the desktop texts)", () => {
    withDesktop(true, () => {
        assert.equal(activateDevice.useDesktopTexts("portal-3f2a9c"), true);
        assert.equal(activateDevice.useDesktopTexts("358240051111110"), true);
    });
});
