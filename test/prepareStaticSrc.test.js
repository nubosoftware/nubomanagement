"use strict";

/**
 * Tests for scripts/prepareStaticSrc.sh's web portal block (SysAid 13793), run with a fake git and npm on PATH:
 * at the default ref a failed clone or npm ci only warns and leaves no nubo-portal folder; an explicit other ref
 * fails the build; nubo-admin failures still fail it.
 *
 * Run with:  node --test test/prepareStaticSrc.test.js
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "..", "scripts", "prepareStaticSrc.sh");

// fake git: "git clone ... <url>" creates the repo folder (a partial one when the clone fails);
// FAIL_CLONE=<name> fails that clone. fake npm: FAIL_NPM=<folder name> fails npm ci there, else creates node_modules.
const FAKE_GIT = `#!/bin/sh
for a in "$@"; do url="$a"; done
name=$(basename "$url" .git)
mkdir -p "$name"
if [ "$FAIL_CLONE" = "$name" ]; then echo "fatal: Remote branch not found" >&2; exit 128; fi
touch "$name/package.json"
`;
const FAKE_NPM = `#!/bin/sh
if [ "$FAIL_NPM" = "$(basename "$PWD")" ]; then echo "npm ERR! boom" >&2; exit 1; fi
mkdir -p node_modules
`;

// portalSrc: the build machine has fetched the portal into the build context (make portal-src).
function run(env, { portalSrc = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prep-static-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), FAKE_GIT, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "npm"), FAKE_NPM, { mode: 0o755 });
    const work = path.join(dir, "work");
    fs.mkdirSync(work);
    if (portalSrc) {
        fs.mkdirSync(path.join(work, "scripts/.nubo-portal"), { recursive: true });
        fs.writeFileSync(path.join(work, "scripts/.nubo-portal/package.json"), "{\"fetched\":true}");
    }
    const r = spawnSync("sh", [SCRIPT], {
        cwd: work, encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}`, ...env },
    });
    const image = path.join(work, "static-image");
    return { status: r.status, stderr: r.stderr, stdout: r.stdout, read: (p) => fs.readFileSync(path.join(image, p), "utf8"), has: (p) => fs.existsSync(path.join(image, p)) };
}

test("all clones succeed: admin, desktop client and portal are prepared", () => {
    const r = run({});
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.has("nubo-admin/node_modules"));
    assert.ok(r.has("nubo-portal/node_modules"));
    assert.match(r.stdout, /nubo-portal main prepared/);
});

test("default ref: a failed portal clone warns, removes the partial folder, the build goes on", () => {
    for (const env of [{ FAIL_CLONE: "nubo-portal" }, { FAIL_CLONE: "nubo-portal", NUBO_PORTAL_REF: "main" }]) {
        const r = run(env);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stderr, /WARNING: nubo-portal main: git clone failed/);
        assert.equal(r.has("nubo-portal"), false, "no partial nubo-portal folder");
        assert.ok(r.has("nubo-admin/node_modules"));
    }
});

test("default ref: a failed portal npm ci warns and leaves no nubo-portal folder", () => {
    const r = run({ FAIL_NPM: "nubo-portal" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING: nubo-portal main: npm ci failed/);
    assert.equal(r.has("nubo-portal"), false);
});

test("an explicit non-default NUBO_PORTAL_REF fails the build on a clone or npm ci failure", () => {
    let r = run({ FAIL_CLONE: "nubo-portal", NUBO_PORTAL_REF: "v1.0" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ERROR: nubo-portal v1.0: git clone failed/);
    assert.equal(r.has("nubo-portal"), false);
    r = run({ FAIL_NPM: "nubo-portal", NUBO_PORTAL_REF: "v1.0" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ERROR: nubo-portal v1.0: npm ci failed/);
});

test("a portal fetched by the build machine is used, without a clone", () => {
    const r = run({ FAIL_CLONE: "nubo-portal", REQUIRE_PORTAL: "1" }, { portalSrc: true });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.read("nubo-portal/package.json"), /fetched/);
    assert.ok(r.has("nubo-portal/node_modules"));
    assert.equal(r.has("../scripts/.nubo-portal"), false, "moved, not copied");
});

test("REQUIRE_PORTAL=1 (releases): no portal fails the build at the default ref too", () => {
    let r = run({ FAIL_CLONE: "nubo-portal", REQUIRE_PORTAL: "1" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ERROR: nubo-portal main: git clone failed/);
    r = run({ FAIL_NPM: "nubo-portal", REQUIRE_PORTAL: "1" }, { portalSrc: true });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ERROR: nubo-portal main: npm ci failed/);
});

test("nubo-admin failures still fail the build (unchanged)", () => {
    assert.notEqual(run({ FAIL_CLONE: "nubo-admin" }).status, 0);
    assert.notEqual(run({ FAIL_NPM: "nubo-admin" }).status, 0);
});
