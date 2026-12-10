"use strict";

/**
 * Tests for src/staticFolders.js: folder list (admin-next behind Settings adminNext) and the rebuild hash.
 *
 * Run with:  node --test --test-force-exit test/staticFolders.test.js
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Common = require("../src/common.js");
const Static = require("../src/staticFolders.js");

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
