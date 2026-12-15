"use strict";

/**
 * Tests for src/activationLink.js redirects to the admin console's Message page (SysAid 13821 M6 P3):
 * "Internal error" must carry a non-zero status (0 = success on that page), and each request reports its own result.
 *
 * Run with:  node --test --test-force-exit test/activationLink.test.js
 */

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const Common = require("../src/common.js");
// requiring common.js starts its settings loader (no Settings.json here): let it fail quietly
Common.fs.watchFile = () => {};
let ActivationLink;

before(async () => {
    await Common.initPromise.catch(() => {});
    if (!Common.redisClient) {
        Common.redisClient = { get() {}, set() {}, del() {} };
    }
    ActivationLink = require("../src/activationLink.js");
});

/** Run the admin-console activation link (isControlPanel) and resolve with the redirect's query */
function runLink(token) {
    return new Promise((resolve) => {
        const req = { params: { token, isControlPanel: true }, header: () => "" };
        const res = {
            writeHead(status, headers) { this.status = status; this.headers = headers; },
            end() {
                const loc = this.headers.Location;
                resolve({ status: this.status, location: loc, query: new URLSearchParams(loc.split("?")[1]) });
            },
            send(body) { resolve({ json: body }); },
        };
        ActivationLink.func(req, res);
    });
}

test("activation link: Internal error redirects to Message with a non-zero status; Token not found keeps status 1", async () => {
    const saved = { db: Common.db, url: Common.controlPanelURL };
    Common.controlPanelURL = "https://cp.nubo0.com/";
    Common.db = Object.assign({}, Common.db, {
        Activation: {
            findAll({ where }) {
                if (where.emailtoken === "broken") {
                    return new Promise((resolve, reject) => setTimeout(() => reject(new Error("db down")), 20));
                }
                return new Promise((resolve) => setTimeout(() => resolve([]), 5));
            },
        },
    });
    try {
        // both at once: each gets its own result (no shared module-level status/message)
        const [broken, missing] = await Promise.all([runLink("broken"), runLink("unknown")]);
        assert.equal(broken.status, 302);
        assert.ok(broken.location.startsWith("https://cp.nubo0.com/html/admin/#/Message?"));
        assert.equal(broken.query.get("message"), "Internal error");
        assert.notEqual(broken.query.get("status"), "0", "an internal error is not shown as a success");
        assert.equal(broken.query.get("status"), String(ActivationLink.STATUS_INTERNAL_ERROR));
        assert.equal(missing.query.get("message"), "Token not found!");
        assert.equal(missing.query.get("status"), "1");
    } finally {
        Common.db = saved.db;
        Common.controlPanelURL = saved.url;
    }
});

test("activation link (device, JSON): an internal error keeps the pre-M6 reply (status 0; client apps unchanged in M6)", async () => {
    const saved = { db: Common.db };
    Common.db = Object.assign({}, Common.db, {
        Activation: { findAll: () => Promise.reject(new Error("db down")) },
    });
    try {
        const r = await new Promise((resolve) => {
            ActivationLink.func({ params: { token: "x" }, header: () => "" }, { send: resolve });
        });
        // pre-M6 shape: status 0 takes the success branch (deviceType, email; both undefined here)
        assert.deepEqual(r, { status: 0, message: "Internal error", deviceType: undefined, email: undefined });
        assert.equal(Common.STATUS_ERROR, 0);
    } finally {
        Common.db = saved.db;
    }
});
