"use strict";

/**
 * Tests for src/staticFolders.js: folder list (admin-next behind Settings adminNext) and the rebuild hash.
 *
 * Run with:  node --test --test-force-exit test/staticFolders.test.js
 */

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Common = require("../src/common.js");
const Static = require("../src/staticFolders.js");

// requiring common.js starts its settings loader in the background (no Settings.json here): let it fail quietly
// before the tests run, instead of throwing from fs.watchFile(undefined) in the middle of them (flaky before)
before(async () => {
    Common.fs.watchFile = () => {};
    await Common.initPromise.catch(() => {});
});

function tmpTree(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "static-test-"));
    for (const [name, content] of Object.entries(files)) {
        const p = path.join(root, name);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    }
    return root;
}

test("folderList without adminNext has 2 entries", () => {
    const saved = Common.adminNext;
    Common.adminNext = false;
    try {
        const list = Static.folderList();
        assert.equal(list.length, 2);
        assert.deepEqual(list.find((f) => f.dist === "admin").exclude, ["next"]);
    } finally {
        Common.adminNext = saved;
    }
});

test("folderList with adminNext has admin-next", () => {
    const saved = Common.adminNext;
    Common.adminNext = true;
    try {
        const list = Static.folderList();
        assert.equal(list.length, 3);
        assert.deepEqual(list.find((f) => f.dist === "admin-next"), { src: "nubo-admin/next", dist: "admin-next" });
    } finally {
        Common.adminNext = saved;
    }
});

test("hash ignores node_modules, dist and excluded next/", async () => {
    const root = tmpTree({ "a.js": "a", "next/x.js": "x", "node_modules/m.js": "m", "dist/d.js": "d" });
    const h1 = await Static.computeMetaHash(root, null, ["next"]);
    fs.writeFileSync(path.join(root, "next/x.js"), "changed!");
    fs.writeFileSync(path.join(root, "node_modules/m.js"), "changed!");
    fs.writeFileSync(path.join(root, "dist/d.js"), "changed!");
    fs.mkdirSync(path.join(root, "next/node_modules"), { recursive: true });
    const h2 = await Static.computeMetaHash(root, null, ["next"]);
    assert.equal(h1, h2);
});

test("hash changes when a src file changes", async () => {
    const root = tmpTree({ "a.js": "a", "sub/b.js": "b" });
    const h1 = await Static.computeMetaHash(root, null, ["next"]);
    fs.writeFileSync(path.join(root, "sub/b.js"), "bigger content");
    const h2 = await Static.computeMetaHash(root, null, ["next"]);
    assert.notEqual(h1, h2);
});

test("hash ignores changes under .git", async () => {
    const root = tmpTree({ "a.js": "a", ".git/HEAD": "ref: refs/heads/x" });
    const h1 = await Static.computeMetaHash(root, null, []);
    fs.writeFileSync(path.join(root, ".git/HEAD"), "ref: refs/heads/other-branch");
    fs.writeFileSync(path.join(root, ".git/index"), "new");
    const h2 = await Static.computeMetaHash(root, null, []);
    assert.equal(h1, h2);
});

test("moduleInit sets moduleLoaded and notifies waiters before admin-next finishes building", async () => {
    const saved = { adminNext: Common.adminNext, rootDir: Common.rootDir, init: Static.prototype.init };
    const savedState = { loaded: Static.moduleLoaded, folders: Static.folders, events: Static.waitEvents };
    let releaseNext;
    const nextGate = new Promise((r) => { releaseNext = r; });
    const inited = [];
    Static.prototype.init = async function () {
        inited.push(this.dist);
        if (this.dist === "admin-next") {
            await nextGate; // simulates a slow npm ci + build
            this.status = Static.STATIC_STATUS_LOADED;
        } else {
            this.status = Static.STATIC_STATUS_LOADED;
        }
    };
    Common.adminNext = true;
    Common.rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "static-root-"));
    Static.moduleLoaded = false;
    Static.folders = {};
    Static.waitEvents = [];
    try {
        const waiter = Static.waitForModuleInit(5000);
        await Static.moduleInit(); // must resolve although admin-next is still building
        assert.equal(Static.moduleLoaded, true);
        assert.equal(await waiter, true);
        assert.equal(inited.length, 3);
        assert.ok(inited.includes("admin-next"), "admin-next init started");
        assert.equal(Static.folders["admin-next"].status, Static.STATIC_STATUS_BUILD, "still building");
        releaseNext();
        await Static.backgroundInit;
        assert.equal(Static.folders["admin-next"].status, Static.STATIC_STATUS_LOADED);
    } finally {
        releaseNext();
        await Static.backgroundInit;
        Static.prototype.init = saved.init;
        Common.adminNext = saved.adminNext;
        Common.rootDir = saved.rootDir;
        Static.moduleLoaded = savedState.loaded;
        Static.folders = savedState.folders;
        Static.waitEvents = savedState.events;
        Static.backgroundInit = null;
    }
});

test("a failing admin-next build is logged as STATIC_STATUS_ERROR and does not affect moduleLoaded", async () => {
    const saved = { adminNext: Common.adminNext, rootDir: Common.rootDir, rebuild: Static.prototype.isRebuildNeeded, build: Static.prototype.buildFolder };
    const savedState = { loaded: Static.moduleLoaded, folders: Static.folders, events: Static.waitEvents };
    Static.prototype.isRebuildNeeded = async function () { return this.dist === "admin-next"; };
    Static.prototype.buildFolder = async function () { throw new Error("npm ci failed"); };
    Common.adminNext = true;
    Common.rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "static-root-"));
    Static.moduleLoaded = false;
    Static.folders = {};
    Static.waitEvents = [];
    try {
        await Static.moduleInit();
        assert.equal(Static.moduleLoaded, true);
        await Static.backgroundInit;
        assert.equal(Static.folders["admin-next"].status, Static.STATIC_STATUS_ERROR);
        assert.equal(Static.folders["admin"].status, Static.STATIC_STATUS_LOADED);
    } finally {
        Static.prototype.isRebuildNeeded = saved.rebuild;
        Static.prototype.buildFolder = saved.build;
        Common.adminNext = saved.adminNext;
        Common.rootDir = saved.rootDir;
        Static.moduleLoaded = savedState.loaded;
        Static.folders = savedState.folders;
        Static.waitEvents = savedState.events;
        Static.backgroundInit = null;
    }
});
