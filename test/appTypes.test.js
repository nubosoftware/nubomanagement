"use strict";

/**
 * App types of the catalog (src/appTypes.js).
 *
 * Run with:  node --test test/appTypes.test.js
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { APP_TYPE_WEB, groupByType, needsDeviceStep, needsImageRebuild, installablePackages } = require("../src/appTypes");

const row = (packagename, apptype) => ({ packagename, apptype });

test("groupByType: mixed types give one group per type, in first-seen order, and lose no package", () => {
    assert.deepEqual(groupByType([row("a", "apk"), row("w", "web"), row("b", "apk")]), [
        { appType: "apk", packageNames: ["a", "b"] },
        { appType: "web", packageNames: ["w"] },
    ]);
});

test("groupByType: a null type is its own group (a missing one counts as null)", () => {
    assert.deepEqual(groupByType([row("a", null), row("b", "apk"), row("c")]), [
        { appType: null, packageNames: ["a", "c"] },
        { appType: "apk", packageNames: ["b"] },
    ]);
    assert.deepEqual(groupByType([]), []);
});

test("only web apps need no device step and no image", () => {
    assert.equal(APP_TYPE_WEB, "web");
    for (const type of ["apk", "deb", null, undefined]) {
        assert.equal(needsDeviceStep(type), true, `device step of ${type}`);
        assert.equal(needsImageRebuild(type), true, `image of ${type}`);
    }
    assert.equal(needsDeviceStep("web"), false);
    assert.equal(needsImageRebuild("web"), false);
});

test("installablePackages: drops web packages, keeps the order and packages without a row", () => {
    assert.deepEqual(
        installablePackages(["norow", "w", "a", "n", "d"], [row("a", "apk"), row("w", "web"), row("n", null), row("d", "deb")]),
        ["norow", "a", "n", "d"]);
    assert.deepEqual(installablePackages([], []), []);
});
