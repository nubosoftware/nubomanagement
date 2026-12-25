"use strict";

/**
 * Tests for the web-only part of src/pluginApps.js (core.Apps for plugins): registerWebOnlyApp and the fromWebOnly
 * option of registerWebApp. The mobile module is an injected fake.
 *
 * Run with:  node --test test/pluginAppsWebOnly.test.js
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const Apps = require("../src/pluginApps");

const PKG = "nubo0.com.urllauncher_3";
const OPTS = { maindomain: "nubo0.com", adminEmail: "a@nubo0.com", appURL: "https://x.example.com", appName: "X" };

function makeApps(mobile) {
    const errors = [];
    const apps = Apps.createApps({ logger: { error(m) { errors.push(String(m)); } }, getMobile: () => mobile });
    return { apps, errors };
}

describe("registerWebOnlyApp", () => {
    test("passes only the known options and returns only {packageName}", async () => {
        const calls = [];
        const { apps } = makeApps({ registerWebOnlyApp: async (o) => { calls.push(o); return { packageName: PKG, more: 1 }; } });
        assert.deepEqual(await apps.registerWebOnlyApp({ ...OPTS, extra: "dropped" }), { packageName: PKG });
        assert.deepEqual(calls, [OPTS]);
    });

    test("no mobile module, or one without web-only apps", async () => {
        for (const mobile of [undefined, { buildWebApp: async () => ({}) }]) {
            await assert.rejects(makeApps(mobile).apps.registerWebOnlyApp(OPTS), /^Error: web-only apps are not available$/);
        }
    });

    test("bad options reject before the mobile module is called", async () => {
        const { apps } = makeApps({ registerWebOnlyApp: async () => assert.fail("called") });
        await assert.rejects(apps.registerWebOnlyApp(undefined), /^Error: invalid options$/);
        await assert.rejects(apps.registerWebOnlyApp({ ...OPTS, maindomain: "../x" }), /^Error: invalid maindomain$/);
    });

    test("the mobile module's Errors come back as is, anything else becomes a safe Error", async () => {
        const busy = makeApps({ registerWebOnlyApp: async () => { throw new Error("build in progress"); } });
        await assert.rejects(busy.apps.registerWebOnlyApp(OPTS), /^Error: build in progress$/);
        const raw = makeApps({ registerWebOnlyApp: async () => { throw "db password=secret"; } });
        await assert.rejects(raw.apps.registerWebOnlyApp(OPTS), /^Error: web app registration failed$/);
        assert.equal(raw.errors.length, 1);
    });

    test("the default export has it", () => {
        assert.equal(typeof Apps.registerWebOnlyApp, "function");
    });
});

describe("registerWebApp fromWebOnly", () => {
    test("forwarded when given, absent otherwise", async () => {
        const calls = [];
        const { apps } = makeApps({ buildWebApp: async (o) => { calls.push(o); return { packageName: PKG, jobId: "j" }; } });
        await apps.registerWebApp({ ...OPTS, fromWebOnly: true });
        await apps.registerWebApp(OPTS);
        assert.equal(calls[0].fromWebOnly, true);
        assert.ok(!("fromWebOnly" in calls[1]));
    });
});
