"use strict";

/**
 * Tests for plugin admin pages (SysAid 13821 M5, one admin since M6): manifest routing (v2 -> admin, v1 refused), the adminPages status,
 * the per-plugin check + per-folder build queue in src/staticFolders.js, and the plugin REST changes in src/plugin.js
 * (upload reply id, config-only POST, FLAGs 0-6/0-7/0-8), and the M5 prep review fixes (#2, #3, #7-#11, #15). No npm
 * runs: buildFolder is an async fake per folder (a test can hold it open with a gate) and
 * commonUtils.execCmd answers "npm" itself (other commands, e.g. cp, run for real).
 *
 * Run with:  node --test --test-force-exit test/pluginAdminPages.test.js
 */

const { test, before, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Common = require("../src/common.js");
const commonUtils = require("../src/commonUtils.js");
const eventLog = require("../src/eventLog.js");
const Static = require("../src/staticFolders.js");
const Plugin = require("../src/plugin.js");
const StaticOwner = require("../src/staticOwner.js");
const AdminPagesStore = require("../src/adminPagesStore.js");

const realExecCmd = commonUtils.execCmd;

// requiring common.js starts its settings loader in the background (no Settings.json here): let it fail quietly
// before the tests run, instead of throwing from fs.watchFile(undefined) in the middle of them
before(async () => {
    Common.fs.watchFile = () => {};
    await Common.initPromise.catch(() => {});
});

let env; // per-test fixture

function write(p, content) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
}

/** A plugin package: dist/main.js plus admin folders. folders: { name: { v2: bool, files } } */
function makePluginSrc(root, folders) {
    const base = path.join(root, "pkg");
    write(path.join(base, "dist", "main.js"), "module.exports = {};");
    for (const [name, def] of Object.entries(folders)) {
        const dir = path.join(base, name);
        write(path.join(dir, "main.js"), def.content || `export default {} // ${name}`);
        if (def.manifest !== undefined) {
            write(path.join(dir, "nubo-admin-plugin.json"), def.manifest);
        } else if (def.v2) {
            write(path.join(dir, "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
        }
    }
    return path.join(base, "dist", "main.js");
}

function gate() {
    let open;
    const p = new Promise((r) => { open = r; });
    return { p, open };
}

beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-admin-pages-"));
    env = {
        root,
        saved: {
            isRestServer: Common.isRestServer, isDaemonProcess: Common.isDaemonProcess,
            srcRoot: Static.srcRootFolder, staticFolder: Static.staticFolder, folders: Static.folders,
            loaded: Static.moduleLoaded, events: Static.waitEvents, slice: Static.MODULE_WAIT_SLICE_MS,
            plugins: Plugin.plugins, pluginsLoaded: Plugin.pluginsLoaded, pluginsFolder: Plugin.pluginsFolder,
            sendMessage: Plugin.sendMessage, buildPluginFolder: Plugin.buildPluginFolder, db: Common.db,
            logAdminEvent: eventLog.logAdminEvent,
            ownerOverride: StaticOwner.override, storeBackend: AdminPagesStore.backend,
            pendingUploads: Plugin.pendingUploads, killGrace: Static.KILL_GRACE_MS, rootDir: Common.rootDir,
        },
        builds: [],
        npm: [],
        checkResult: () => ({ stdout: "ok" }),
    };
    Common.isRestServer = true;
    Common.isDaemonProcess = false;
    Static.srcRootFolder = path.join(root, "static-src");
    Static.staticFolder = path.join(root, "static");
    const admin = new Static("nubo-admin", "admin", ["next"]);
    write(path.join(admin.srcPath, "package.json"), JSON.stringify({ scripts: { build: "x", "check:plugin": "y" } }));
    fs.mkdirSync(path.join(admin.srcPath, "node_modules"), { recursive: true });
    for (const f of [admin]) {
        f.buildFolder = async () => {
            env.builds.push({ dist: f.dist, plugins: listPlugins(f) });
            if (env.buildHook) {
                await env.buildHook(f);
            }
        };
    }
    Static.folders = { admin };
    Static.moduleLoaded = true;
    Static.waitEvents = [];
    commonUtils.execCmd = async (cmd, args, opts) => {
        if (cmd === "npm") {
            env.npm.push({ args, cwd: opts && opts.cwd });
            if (args[0] === "run" && args[1] === "check:plugin") {
                env.checkOpts = opts;
                const r = await env.checkResult(args[3]);
                if (r.fail) {
                    const e = new Error("exit 1");
                    e.killed = !!r.killed;
                    throw new commonUtils.ExecCmdError("Error: Command failed", e, r.stdout || "", r.stderr || "");
                }
                return { stdout: r.stdout || "", stderr: "" };
            }
            return { stdout: "", stderr: "" };
        }
        return realExecCmd(cmd, args, opts);
    };
    Plugin.sendMessage = (msg) => { env.messages = (env.messages || []).concat([msg]); };
    eventLog.logAdminEvent = () => {};
});

afterEach(async () => {
    const s = env.saved;
    // let a test's background queue work finish before its folders go away
    for (const f of Object.values(Static.folders || {})) {
        if (f && f._building) {
            await f._building;
        }
    }
    commonUtils.execCmd = realExecCmd;
    Common.isRestServer = s.isRestServer;
    Common.isDaemonProcess = s.isDaemonProcess;
    Static.srcRootFolder = s.srcRoot;
    Static.staticFolder = s.staticFolder;
    Static.folders = s.folders;
    Static.moduleLoaded = s.loaded;
    Static.waitEvents = s.events;
    Static.MODULE_WAIT_SLICE_MS = s.slice;
    Plugin.plugins = s.plugins;
    Plugin.pluginsLoaded = s.pluginsLoaded;
    Plugin.pluginsFolder = s.pluginsFolder;
    Plugin.sendMessage = s.sendMessage;
    Plugin.buildPluginFolder = s.buildPluginFolder;
    Common.db = s.db;
    eventLog.logAdminEvent = s.logAdminEvent;
    StaticOwner.override = s.ownerOverride;
    AdminPagesStore.backend = s.storeBackend;
    Static.KILL_GRACE_MS = s.killGrace;
    Common.rootDir = s.rootDir;
    Plugin.pendingUploads = s.pendingUploads;
    Plugin.pendingUploads.clear();
    fs.rmSync(env.root, { recursive: true, force: true });
});

function listPlugins(folder) {
    const dir = path.join(folder.srcPath, "src", "plugins");
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function copyPath(dist, id) {
    return Static.folders[dist].pluginPath(id);
}

function makePlugin(id, staticPlugIns, moduleJS) {
    const p = new Plugin({ id, active: 1 });
    p.staticPlugIns = staticPlugIns;
    p.moduleJS = moduleJS;
    return p;
}

// ---------------------------------------------------------------- routing + status

test("v2 folder: copied to the admin, checked, one admin build, status building -> ok", async () => {
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    assert.deepEqual(p.adminPages, { status: "building" });
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.ok(fs.existsSync(path.join(copyPath("admin", "appx"), "main.js")));
    assert.ok(fs.existsSync(path.join(copyPath("admin", "appx"), ".hash")));
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["appx"] }]);
    assert.deepEqual(env.npm.map((c) => c.args), [["run", "check:plugin", "--", "appx"]]);
    assert.equal(env.npm[0].cwd, Static.folders["admin"].srcPath);
});

/** Capture logger.warn / logger.info lines of staticFolders.js and plugin.js while fn runs */
async function captureLogs(fn) {
    const lines = [];
    const loggers = [Static.__logger, Plugin.__logger].filter(Boolean);
    assert.equal(loggers.length, 2, "test hooks: staticFolders.js and plugin.js export their logger");
    const saved = loggers.map((l) => ({ warn: l.warn, info: l.info }));
    for (const l of loggers) {
        l.warn = (msg) => lines.push(`warn: ${msg}`);
        l.info = (msg) => lines.push(`info: ${msg}`);
    }
    try {
        await fn();
    } finally {
        loggers.forEach((l, i) => Object.assign(l, saved[i]));
    }
    return lines;
}

test("no manifest (v1 pages): refused, nothing copied, a previous copy removed, status needsMigration with the migrate log", async () => {
    const moduleJS = makePluginSrc(env.root, { admin: {} });
    // a built copy of an earlier version (v2 pages); old Vue 2 copies are already purged by the folder's startup
    // (staticFolders.test.js)
    write(path.join(copyPath("admin", "oldp"), "main.js"), "earlier copy");
    write(path.join(copyPath("admin", "oldp"), "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
    write(path.join(copyPath("admin", "oldp"), ".hash"), "h");
    const p = makePlugin("oldp", [{ staticFolder: "admin", path: "../admin" }], moduleJS);
    const logs = await captureLogs(async () => {
        await p.initStaticPlugins();
        assert.deepEqual(p.adminPages, { status: "needsMigration" });
        await p.adminPagesDone;
    });
    assert.deepEqual(p.adminPages, { status: "needsMigration" });
    assert.ok(!fs.existsSync(copyPath("admin", "oldp")), "previous copy removed");
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: [] }], "rebuilt without it");
    assert.equal(env.npm.length, 0, "no check: nothing copied");
    assert.ok(logs.includes("warn: plugin oldp: admin pages use the old (Vue 2) admin API; migrate them (apiVersion 2)"), logs.join("\n"));
});

test("v1 pages of a plugin with no previous copy: refused without a build", async () => {
    const moduleJS = makePluginSrc(env.root, { admin: {} });
    const p = makePlugin("oldp", [{ staticFolder: "admin", path: "../admin" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "needsMigration" });
    assert.ok(!fs.existsSync(copyPath("admin", "oldp")));
    assert.deepEqual(env.builds, []);
    // called directly, the folder refuses it too
    const r = await Static.addPluginToStaticFolder("admin", path.join(path.dirname(moduleJS), "../admin"), "oldp");
    assert.equal(r.ok, false);
    assert.equal(r.folder, null);
    assert.match(r.message, /old \(Vue 2\) admin API; migrate them \(apiVersion 2\)/);
    assert.ok(!fs.existsSync(copyPath("admin", "oldp")));
});

test("invalid manifest or apiVersion 1: refused as v1", async () => {
    for (const manifest of ["{not json", JSON.stringify({ apiVersion: "2" }), JSON.stringify({ apiVersion: 1 })]) {
        const dir = path.join(env.root, `m${manifest.length}`);
        write(path.join(dir, "nubo-admin-plugin.json"), manifest);
        const route = await Static.routeStaticPlugin("admin", dir, "x");
        assert.deepEqual(route, { folder: null, admin: true, apiVersion: 1, message: Static.V1_MESSAGE });
    }
    const v2dir = path.join(env.root, "v2");
    write(path.join(v2dir, "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
    assert.deepEqual(await Static.routeStaticPlugin("admin", v2dir, "x"), { folder: "admin", admin: true, apiVersion: 2 });
    assert.deepEqual(await Static.routeStaticPlugin("desktop", env.root, "x"), { folder: "desktop", admin: false, apiVersion: 1 });
});

test("a stale adminNext setting changes nothing: v2 pages still go to the admin", async () => {
    for (const value of [true, false]) {
        Common.adminNext = value;
        const v2dir = path.join(env.root, "v2");
        write(path.join(v2dir, "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
        assert.equal((await Static.routeStaticPlugin("admin", v2dir, "x")).folder, "admin");
    }
    delete Common.adminNext;
});

test("two admin entries (v1 + v2): the v2 entry is used, the v1 entry ignored with an info log (no migrate warning)", async () => {
    const moduleJS = makePluginSrc(env.root, { admin: {}, "admin-next": { v2: true } });
    const p = makePlugin("both", [
        { staticFolder: "admin", path: "../admin" },
        { staticFolder: "admin", path: "../admin-next" },
    ], moduleJS);
    const logs = await captureLogs(async () => {
        await p.initStaticPlugins();
        assert.deepEqual(p.adminPages, { status: "building" });
        await p.adminPagesDone;
    });
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.match(fs.readFileSync(path.join(copyPath("admin", "both"), "main.js"), "utf-8"), /\/\/ admin-next$/);
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["both"] }]);
    assert.ok(!logs.some((l) => /migrate them/.test(l)), logs.join("\n"));
    assert.ok(logs.includes("info: plugin both: old (Vue 2) admin entry admin ignored; its apiVersion 2 admin entry is used"), logs.join("\n"));
});

test("no admin entry: status none", async () => {
    const moduleJS = makePluginSrc(env.root, { desk: {} });
    Static.folders.desktop = new Static("nubo-desktop-client", "desktop");
    Static.folders.desktop.buildFolder = async () => { env.builds.push({ dist: "desktop" }); };
    const p = makePlugin("d", [{ staticFolder: "desktop", path: "../desk" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "none" });
    assert.deepEqual(env.builds, [{ dist: "desktop" }]);
});

test("check failure: copy and .hash removed, buildFailed with the last 20 lines; a new plugin's failure needs no build", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `src/plugins/bad/main.ts(${i + 1},1): error TS2304`);
    env.checkResult = (id) => (id === "bad" ? { fail: true, stdout: lines.join("\n") } : { stdout: "ok" });
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("bad", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.equal(p.adminPages.status, "buildFailed");
    assert.equal(p.adminPages.message.split("\n").length, 20);
    assert.equal(p.adminPages.message.split("\n")[0], lines[10]);
    assert.equal(p.adminPages.message.split("\n")[19], lines[29]);
    assert.ok(!fs.existsSync(copyPath("admin", "bad")), "copy removed (with its .hash)");
    assert.deepEqual(env.builds, [], "the console did not change: nothing to build");

    // the next init retries (no stale hash saying "already up to date")
    env.checkResult = () => ({ stdout: "ok" });
    const p2 = makePlugin("bad", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p2.initStaticPlugins();
    await p2.adminPagesDone;
    assert.deepEqual(p2.adminPages, { status: "ok" });
});

test("missing check:plugin script: check skipped, build runs", async () => {
    write(path.join(Static.folders["admin"].srcPath, "package.json"), JSON.stringify({ scripts: { build: "x" } }));
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.equal(env.npm.length, 0);
    assert.equal(env.builds.length, 1);
});

test("admin full build failure: copy removed, buildFailed, console rebuilt without it (FLAG 0-2)", async () => {
    let n = 0;
    env.buildHook = async (f) => {
        if (f.dist === "admin" && listPlugins(f).includes("appx")) {
            n++;
            throw new commonUtils.ExecCmdError("Error: Command failed", null, "vite build\nerror: boom", "");
        }
    };
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "buildFailed", message: "vite build\nerror: boom" });
    assert.ok(!fs.existsSync(copyPath("admin", "appx")));
    await Static.folders["admin"]._building;
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["appx"] }, { dist: "admin", plugins: [] }]);
});

test("desktop full build failure: copy kept but its .hash removed so the next add retries (FLAG 0-2)", async () => {
    Static.folders.desktop = new Static("nubo-desktop-client", "desktop");
    Static.folders.desktop.buildFolder = async () => {
        env.builds.push({ dist: "desktop" });
        if (env.buildHook) {
            await env.buildHook(Static.folders.desktop);
        }
    };
    env.buildHook = async () => { throw new Error("desktop build failed"); };
    const moduleJS = makePluginSrc(env.root, { desk: {} });
    const r = await Static.addPluginToStaticFolder("desktop", path.join(path.dirname(moduleJS), "../desk"), "dp");
    assert.equal(r.ok, false);
    assert.equal(r.message, "desktop build failed");
    assert.ok(fs.existsSync(path.join(Static.folders.desktop.pluginPath("dp"), "main.js")));
    assert.ok(!fs.existsSync(path.join(Static.folders.desktop.pluginPath("dp"), ".hash")));
    env.buildHook = null;
    const r2 = await Static.addPluginToStaticFolder("desktop", path.join(path.dirname(moduleJS), "../desk"), "dp");
    assert.equal(r2.ok, true);
    assert.equal(r2.upToDate, undefined, "rebuilt, not 'already up to date'");
    assert.equal(env.builds.length, 2);
    assert.equal(env.npm.length, 0, "desktop copies are not checked");
});

// ---------------------------------------------------------------- queue

test("build queue: one build at a time, pending requests coalesce into one build (FLAG 0-3)", async () => {
    const folder = Static.folders["admin"];
    const g = gate();
    let running = 0;
    let maxRunning = 0;
    env.buildHook = async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        if (env.builds.length === 1) {
            await g.p;
        }
        running--;
    };
    const first = folder.queueBuild();
    await waitFor(() => env.builds.length === 1);
    const src = path.join(env.root, "srcA");
    write(path.join(src, "main.js"), "a");
    const stage = await folder.stageCopy("a", src);
    const waiting = [folder.queueBuild(), folder.queueAdd("a", stage, "h-a", true), folder.queueBuild()];
    assert.ok(await folder.hasCopy("a"), "a is in the pending batch");
    g.open();
    const results = await Promise.all([first, ...waiting]);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    assert.equal(env.builds.length, 2, "1 running + 1 coalesced");
    assert.deepEqual(env.builds[1].plugins, ["a"]);
    assert.equal(maxRunning, 1);
    assert.equal(folder._building, null);
});

// ---------------------------------------------------------------- concurrency (review #2, #3, #9)

/** Plugin with a v2 admin folder at <root>/<id>/admin-next, content tagged with `tag` */
function v2Plugin(id, tag = "v1") {
    const root = path.join(env.root, id);
    const moduleJS = makePluginSrc(root, { "admin-next": { v2: true, content: `export default {} // ${id} ${tag}` } });
    return makePlugin(id, [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
}

async function waitFor(cond, ms = 2000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) {
            throw new Error("waitFor timed out");
        }
        await new Promise((r) => setTimeout(r, 5));
    }
}

/** Fail the test if a build ever includes a copy that did not pass its check */
function guardUncheckedCopies() {
    env.passed = new Set();
    const prev = env.checkResult;
    env.checkResult = async (id) => {
        const r = await prev(id);
        if (!r.fail) {
            env.passed.add(id);
        }
        return r;
    };
    env.buildHook = async (f) => {
        if (f.dist === "admin") {
            for (const id of listPlugins(f)) {
                assert.ok(env.passed.has(id), `build of the admin included unchecked copy ${id}`);
            }
        }
        if (env.buildHook2) {
            await env.buildHook2(f);
        }
    };
}

test("a copy landing during another plugin's check waits in staging and is never built unchecked (#2 scenario A)", async () => {
    const holdA = gate();
    env.checkResult = async (id) => {
        if (id === "a") {
            await holdA.p;
            return { stdout: "ok" };
        }
        return { fail: true, stdout: "src/plugins/b/main.ts(1,1): error TS2322: bad type" };
    };
    guardUncheckedCopies();
    const a = v2Plugin("a");
    const b = v2Plugin("b");
    await a.initStaticPlugins();
    await waitFor(() => env.npm.some((c) => c.args[3] === "a"));
    await b.initStaticPlugins();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(listPlugins(Static.folders["admin"]), ["a"], "b is staged, not in src/plugins, while a is checked");
    assert.deepEqual(b.adminPages, { status: "building" });
    holdA.open();
    await Promise.all([a.adminPagesDone, b.adminPagesDone]);
    assert.deepEqual(a.adminPages, { status: "ok" }, "a is not blamed for b");
    assert.equal(b.adminPages.status, "buildFailed");
    assert.match(b.adminPages.message, /TS2322/);
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["a"] }]);
    assert.deepEqual(listPlugins(Static.folders["admin"]), ["a"]);
    assert.ok(fs.existsSync(path.join(copyPath("admin", "a"), ".hash")));
    assert.deepEqual(fs.readdirSync(Static.folders["admin"].stagingPath()).filter((n) => n !== ".hold"), [], "staging cleaned");
});

test("a removal requested during a build waits for it (#2 scenario B)", async () => {
    const a = v2Plugin("a");
    const c = v2Plugin("c");
    await c.initStaticPlugins();
    await c.adminPagesDone;
    env.builds = [];
    const hold = gate();
    let cDuringBuild;
    env.buildHook = async (f) => {
        if (env.builds.length === 1) {
            await hold.p;
            cDuringBuild = fs.existsSync(path.join(copyPath("admin", "c"), "main.js"));
        }
    };
    await a.initStaticPlugins();
    await waitFor(() => env.builds.length === 1);
    const removal = Static.removePluginFromStaticFolder("admin", "c");
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(fs.existsSync(copyPath("admin", "c")), "c still there while the build runs");
    hold.open();
    await Promise.all([a.adminPagesDone, removal]);
    assert.equal(cDuringBuild, true);
    assert.deepEqual(a.adminPages, { status: "ok" });
    assert.deepEqual(env.builds.map((b) => b.plugins), [["a", "c"], ["a"]]);
    assert.ok(!fs.existsSync(copyPath("admin", "c")));
});

test("a re-upload during the plugin's own check does not touch the copy being checked (#2 scenario C)", async () => {
    const hold = gate();
    const seen = [];
    env.checkResult = async (id) => {
        seen.push(fs.readFileSync(path.join(copyPath("admin", id), "main.js"), "utf-8"));
        if (seen.length === 1) {
            await hold.p;
            seen.push(fs.readFileSync(path.join(copyPath("admin", id), "main.js"), "utf-8"));
        }
        return { stdout: "ok" };
    };
    const p1 = v2Plugin("a", "v1");
    await p1.initStaticPlugins();
    await waitFor(() => seen.length === 1);
    const p2 = v2Plugin("a", "v2"); // same plugin root: rewrites the source folder
    await p2.initStaticPlugins();
    hold.open();
    await Promise.all([p1.adminPagesDone, p2.adminPagesDone]);
    assert.match(seen[0], /a v1/);
    assert.match(seen[1], /a v1/, "unchanged during its check");
    assert.match(seen[2], /a v2/, "v2 checked in the next batch");
    assert.match(fs.readFileSync(path.join(copyPath("admin", "a"), "main.js"), "utf-8"), /a v2/);
    assert.deepEqual(p2.adminPages, { status: "ok" });
    assert.deepEqual(env.builds.map((b) => b.plugins), [["a"], ["a"]]);
});

test("coalesced batch whose build fails: only the plugin that breaks it is removed (#9)", async () => {
    const folder = Static.folders["admin"];
    const hold = gate();
    env.buildHook = async (f) => {
        if (env.builds.length === 1) {
            await hold.p;
        }
        if (listPlugins(f).includes("b")) {
            throw new commonUtils.ExecCmdError("Error: Command failed", null, "", "[vite]: Rollup failed to resolve import \"x\" from \"src/plugins/b/main.ts\"");
        }
    };
    const first = folder.queueBuild();
    await waitFor(() => env.builds.length === 1);
    const a = v2Plugin("a");
    const b = v2Plugin("b");
    await a.initStaticPlugins();
    await b.initStaticPlugins();
    await waitFor(() => folder._pending && folder._pending.items.size === 2);
    hold.open();
    await Promise.all([first, a.adminPagesDone, b.adminPagesDone]);
    assert.deepEqual(a.adminPages, { status: "ok" });
    assert.equal(b.adminPages.status, "buildFailed");
    assert.match(b.adminPages.message, /Rollup failed to resolve import/);
    // [] init, [a,b] fails, [] baseline, [a] ok; [a,b] again is known to fail: b blamed without building it
    assert.deepEqual(env.builds.map((x) => x.plugins), [[], ["a", "b"], [], ["a"]]);
    assert.deepEqual(listPlugins(folder), ["a"]);
    assert.ok(fs.existsSync(path.join(copyPath("admin", "a"), ".hash")));
    assert.deepEqual(folder.stateOf("a"), { ok: true });
});

test("two new plugins that each break the build: both blamed, each with its own error; a good one is kept (#9)", async () => {
    const folder = Static.folders["admin"];
    const hold = gate();
    env.buildHook = async (f) => {
        if (env.builds.length === 1) {
            await hold.p;
        }
        const bad = listPlugins(f).filter((id) => id !== "a");
        if (bad.length) {
            throw new commonUtils.ExecCmdError("Error: Command failed", null, "", `error in ${bad.join(",")}`);
        }
    };
    const first = folder.queueBuild();
    await waitFor(() => env.builds.length === 1);
    const ps = ["a", "b", "c"].map((id) => v2Plugin(id));
    for (const p of ps) {
        await p.initStaticPlugins();
    }
    await waitFor(() => folder._pending && folder._pending.items.size === 3);
    hold.open();
    await Promise.all([first, ...ps.map((p) => p.adminPagesDone)]);
    assert.deepEqual(ps[0].adminPages, { status: "ok" });
    assert.deepEqual(ps[1].adminPages, { status: "buildFailed", message: "error in b" });
    assert.deepEqual(ps[2].adminPages, { status: "buildFailed", message: "error in c" });
    assert.deepEqual(listPlugins(folder), ["a"]);
});

// ---------------------------------------------------------------- init build vs up-to-date copies (review #3, #7)

/** An admin copy that was in a successful build: same files and .hash as addPluginToStaticFolder leaves */
async function committedCopy(p) {
    const srcPath = path.join(path.dirname(p.moduleJS), p.staticPlugIns[0].path);
    const dest = copyPath("admin", p.id);
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(srcPath, dest, { recursive: true });
    fs.writeFileSync(path.join(dest, ".hash"), await Static.computeMetaHash(srcPath));
}

test("up-to-date copy during the folder's init build: building until it ends, then ok (#3)", async () => {
    const folder = Static.folders["admin"];
    const p = v2Plugin("a");
    await committedCopy(p);
    const hold = gate();
    env.buildHook = async () => { await hold.p; };
    const init = folder.init(); // no dist .hash: rebuild needed
    await waitFor(() => env.builds.length === 1);
    await p.initStaticPlugins();
    let settled = false;
    p.adminPagesDone.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(settled, false);
    assert.deepEqual(p.adminPages, { status: "building" });
    hold.open();
    await Promise.all([init, p.adminPagesDone]);
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.equal(folder.status, Static.STATIC_STATUS_LOADED);
    assert.deepEqual(env.builds.map((b) => b.plugins), [["a"]]);
});

test("init build fails with no plugin to blame: every plugin in it reports the core error (#3)", async () => {
    const folder = Static.folders["admin"];
    const p = v2Plugin("a");
    await committedCopy(p);
    env.buildHook = async () => {
        throw new commonUtils.ExecCmdError("Error: Command failed", null, "", "src/stores/session.ts(3,1): error TS1005: core");
    };
    const init = folder.init();
    await p.initStaticPlugins();
    await Promise.all([init, p.adminPagesDone]);
    assert.equal(folder.status, Static.STATIC_STATUS_ERROR);
    assert.deepEqual(p.adminPages, { status: "buildFailed", message: "src/stores/session.ts(3,1): error TS1005: core" });
    assert.deepEqual(env.npm.map((c) => c.args[3]), ["a"], "the copy was checked again (it passed)");
    assert.ok(fs.existsSync(copyPath("admin", "a")), "a copy that passes its check is kept");
});

test("init build fails because a core change breaks an installed copy: that copy is removed and the console rebuilt (#3)", async () => {
    const folder = Static.folders["admin"];
    const p = v2Plugin("a");
    const q = v2Plugin("q");
    await committedCopy(p);
    await committedCopy(q);
    env.checkResult = (id) => (id === "q" ? { fail: true, stdout: "src/plugins/q/main.ts(1,1): error TS2305: no export" } : { stdout: "ok" });
    env.buildHook = async (f) => {
        if (listPlugins(f).includes("q")) {
            throw new commonUtils.ExecCmdError("Error: Command failed", null, "", "vue-tsc failed in q");
        }
    };
    const init = folder.init();
    await p.initStaticPlugins();
    await q.initStaticPlugins();
    await Promise.all([init, p.adminPagesDone, q.adminPagesDone]);
    assert.equal(folder.status, Static.STATIC_STATUS_LOADED);
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.deepEqual(q.adminPages, { status: "buildFailed", message: "src/plugins/q/main.ts(1,1): error TS2305: no export" });
    assert.deepEqual(env.builds.map((b) => b.plugins), [["a", "q"], ["a"]]);
});

test(".hash is written only after the build succeeds; at startup a copy without .hash is removed (#7)", async () => {
    const folder = Static.folders["admin"];
    const hold = gate();
    let hashDuringBuild;
    env.buildHook = async () => {
        hashDuringBuild = fs.existsSync(path.join(copyPath("admin", "a"), ".hash"));
        await hold.p;
    };
    const a = v2Plugin("a");
    await a.initStaticPlugins();
    await waitFor(() => env.builds.length === 1);
    hold.open();
    await a.adminPagesDone;
    assert.equal(hashDuringBuild, false);
    assert.ok(fs.existsSync(path.join(copyPath("admin", "a"), ".hash")));

    // "restart": a copy left without .hash (crash during its check/build) is removed, a committed one is kept
    write(path.join(copyPath("admin", "half"), "main.js"), "partial");
    const restarted = new Static("nubo-admin", "admin", ["next"]);
    restarted.buildFolder = folder.buildFolder;
    Static.folders["admin"] = restarted;
    env.buildHook = null;
    await restarted.init();
    assert.deepEqual(listPlugins(restarted), ["a"]);
    assert.equal(restarted.status, Static.STATIC_STATUS_LOADED);
});

test("a failed copy (cp error) leaves nothing in src/plugins or in staging (#7)", async () => {
    const real = commonUtils.execCmd;
    commonUtils.execCmd = async (cmd, args, opts) => {
        if (cmd === "cp") {
            write(path.join(args[2], "half.js"), "partial"); // ENOSPC halfway
            throw new commonUtils.ExecCmdError("Error: Command failed: cp", new Error("exit 1"), "", "cp: No space left on device");
        }
        return real(cmd, args, opts);
    };
    const a = v2Plugin("a");
    await a.initStaticPlugins();
    await a.adminPagesDone;
    assert.equal(a.adminPages.status, "buildFailed");
    assert.match(a.adminPages.message, /No space left/);
    assert.ok(!fs.existsSync(copyPath("admin", "a")));
    const staging = Static.folders["admin"].stagingPath();
    assert.deepEqual(fs.existsSync(staging) ? fs.readdirSync(staging) : [], []);
    assert.deepEqual(env.builds, []);
});

// ---------------------------------------------------------------- queue robustness (review #8)

test("an exception inside the drain loop settles every waiter (never stuck at building) and the queue keeps working (#8)", async () => {
    const folder = Static.folders["admin"];
    const realCheck = folder.runPluginCheck;
    folder.runPluginCheck = async () => { throw new Error("EACCES: permission denied, rm"); };
    const a = v2Plugin("a");
    await a.initStaticPlugins();
    await a.adminPagesDone;
    assert.equal(a.adminPages.status, "buildFailed");
    assert.match(a.adminPages.message, /EACCES/);
    assert.ok(!fs.existsSync(copyPath("admin", "a")), "the possibly unchecked copy is removed");
    await waitFor(() => folder._building === null);
    folder.runPluginCheck = realCheck;
    const a2 = v2Plugin("a", "v2");
    await a2.initStaticPlugins();
    await a2.adminPagesDone;
    assert.deepEqual(a2.adminPages, { status: "ok" });
});

test("check timeout: buildFailed says 'timed out'; check and build commands get a timeout (#8)", async () => {
    env.checkResult = () => ({ fail: true, killed: true, stdout: "still type checking" });
    const a = v2Plugin("a");
    await a.initStaticPlugins();
    await a.adminPagesDone;
    assert.equal(a.adminPages.status, "buildFailed");
    assert.match(a.adminPages.message.split("\n")[0], /^npm run check:plugin -- a timed out after 5 min$/);
    assert.equal(env.checkOpts.timeout, Static.CHECK_TIMEOUT_MS);

    // the real buildFolder passes BUILD_TIMEOUT_MS to npm run build
    const f = new Static("nubo-admin", "admin", ["next"]);
    let buildOpts;
    commonUtils.execCmd = async (cmd, args, opts) => {
        buildOpts = opts;
        const e = new Error("killed");
        e.killed = true;
        throw new commonUtils.ExecCmdError("Error: Command failed", e, "", "");
    };
    await assert.rejects(f.buildFolder(), /npm run build timed out after 20 min/);
    assert.equal(buildOpts.timeout, Static.BUILD_TIMEOUT_MS);
});

test("execWithTimeout kills a hung command", async () => {
    await assert.rejects(Static.execWithTimeout("sleep", "sleep", ["5"], {}, 100), (err) => err.timedOut === true && /sleep timed out/.test(err.message));
});

test("re-init while the plugin's build is queued: 'up to date' reports that build's result", async () => {
    const g = gate();
    env.buildHook = async () => { await g.p; };
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p1 = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p1.initStaticPlugins();
    await new Promise((r) => setTimeout(r, 50));
    const p2 = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p2.initStaticPlugins();
    let settled = false;
    p2.adminPagesDone.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(settled, false, "waits for the running build");
    assert.deepEqual(p2.adminPages, { status: "building" });
    g.open();
    await Promise.all([p1.adminPagesDone, p2.adminPagesDone]);
    assert.deepEqual(p2.adminPages, { status: "ok" });
    assert.equal(env.builds.length, 1);
});

test("boot-time add waits for the module past one wait slice instead of failing (FLAG 0-4)", async () => {
    Static.moduleLoaded = false;
    Static.MODULE_WAIT_SLICE_MS = 20;
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const add = Static.addPluginToStaticFolder("admin", path.join(path.dirname(moduleJS), "../admin-next"), "late");
    await new Promise((r) => setTimeout(r, 70));
    Static.moduleLoaded = true;
    const r = await add;
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(path.join(copyPath("admin", "late"), "main.js")));
});

// ---------------------------------------------------------------- removal

test("deactivate: the admin copy is removed and the admin rebuilt", async () => {
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    env.builds = [];
    await Static.removePluginFromStaticFolder("admin", "appx");
    assert.ok(!fs.existsSync(copyPath("admin", "appx")));
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: [] }]);

    // Plugin.removeStaticPlugins resets the status; declaring "admin" twice removes once
    const p2 = makePlugin("both", [{ staticFolder: "admin", path: "a" }, { staticFolder: "admin", path: "b" }], moduleJS);
    p2.adminPages = { status: "ok" };
    const calls = [];
    const saved = Static.removePluginFromStaticFolder;
    Static.removePluginFromStaticFolder = async (f, id) => { calls.push([f, id]); };
    try {
        await p2.removeStaticPlugins();
    } finally {
        Static.removePluginFromStaticFolder = saved;
    }
    assert.deepEqual(calls, [["admin", "both"]]);
    assert.deepEqual(p2.adminPages, { status: "none" });
});

test("upgrade v1 -> v2: the old Vue 2 copy (with an old .hash) is replaced by the checked v2 copy in one build", async () => {
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    write(path.join(copyPath("admin", "appx"), "main.js"), "old");
    write(path.join(copyPath("admin", "appx"), ".hash"), "old-hash");
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.match(fs.readFileSync(path.join(copyPath("admin", "appx"), "main.js"), "utf-8"), /\/\/ admin-next$/);
    assert.ok(fs.existsSync(path.join(copyPath("admin", "appx"), "nubo-admin-plugin.json")));
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["appx"] }]);
    assert.deepEqual(env.npm.map((c) => c.args), [["run", "check:plugin", "--", "appx"]]);
});

// ---------------------------------------------------------------- REST

function fakeRes() {
    const res = { body: undefined, send(b) { res.body = b; } };
    return res;
}

function loadedPlugin(over = {}) {
    const dbItem = Object.assign({ id: "cfg", active: 1, configuration: JSON.stringify({ a: 1 }), saves: 0 }, over);
    dbItem.save = async () => { dbItem.saves++; };
    const p = new Plugin(dbItem);
    p.confDescriptions = [{ key: "a", name: "A", dataType: "number" }];
    Plugin.plugins = { [p.id]: p };
    Plugin.pluginsLoaded = true;
    return p;
}

test("GET api/plugins and api/plugins/<id> include adminPages", async () => {
    const p = loadedPlugin();
    p.adminPages = { status: "buildFailed", message: "x" };
    const r1 = fakeRes();
    await Plugin.getAll({}, r1);
    assert.deepEqual(r1.body.results[0].adminPages, { status: "buildFailed", message: "x" });
    const r2 = fakeRes();
    await Plugin.getPlugin("cfg", {}, r2);
    assert.deepEqual(r2.body.plugin.adminPages, { status: "buildFailed", message: "x" });
});

test("POST api/plugins/<id> with configuration only: saves config, active unchanged", async () => {
    const p = loadedPlugin();
    const res = fakeRes();
    await Plugin.update("cfg", { params: { configuration: { a: 2 } } }, res);
    assert.equal(res.body.status, Common.STATUS_OK);
    assert.equal(p.active, true);
    assert.equal(p.dbItem.active, 1);
    assert.deepEqual(JSON.parse(p.dbItem.configuration), { a: 2 });
    assert.deepEqual(env.messages, [{ command: "init", pluginId: "cfg" }]);

    // inactive plugin stays inactive too
    const q = loadedPlugin({ active: 0 });
    env.messages = [];
    await Plugin.update("cfg", { params: { configuration: { a: 3 } } }, fakeRes());
    assert.equal(q.active, false);
    assert.equal(q.dbItem.active, 0);

    // neither active nor configuration: invalid
    const bad = fakeRes();
    await Plugin.update("cfg", { params: {} }, bad);
    assert.equal(bad.body.status, Common.STATUS_ERROR);

    // active still toggles
    loadedPlugin({ active: 1 });
    const off = fakeRes();
    await Plugin.update("cfg", { params: { active: false } }, off);
    assert.equal(Plugin.plugins.cfg.active, false);
});

function setupUpload(moduleSource) {
    Plugin.pluginsFolder = path.join(env.root, "plugins");
    fs.mkdirSync(Plugin.pluginsFolder, { recursive: true });
    const tgz = path.join(env.root, "upload.tgz");
    fs.writeFileSync(tgz, "fake tgz");
    Plugin.buildPluginFolder = async (sandboxPath, packagePath, updatePlugin, id) => {
        if (updatePlugin && id !== "newp") {
            throw new Error("id mismatch");
        }
        write(path.join(sandboxPath, "node_modules", "newp", "main.js"), moduleSource);
        return { name: "newp", version: "1.0.0", description: "d", main: path.join("node_modules", "newp", "main.js") };
    };
    const created = [];
    Common.db = { Plugins: { create: async (o) => { created.push(o); return o; } } };
    Plugin.pluginsLoaded = true;
    return { req: { files: { file: { name: "upload.tgz", path: tgz } } }, created };
}

const GOOD_MODULE = "module.exports = { getPluginModule: () => ({ init() {} }) };";

test("PUT api/plugins (upload) replies {status:1, message, id}", async () => {
    Plugin.plugins = {};
    const { req, created } = setupUpload(GOOD_MODULE);
    const res = fakeRes();
    await Plugin.upload(req, res);
    assert.deepEqual(res.body, { status: Common.STATUS_OK, message: "Uploaded", id: "newp" });
    assert.equal(created[0].id, "newp");
    assert.ok(fs.existsSync(path.join(Plugin.pluginsFolder, "plugin_newp", "packagehash")));
    assert.deepEqual(fs.readdirSync(Plugin.pluginsFolder), ["plugin_newp"]);
});

test("failed upload leaves no sandbox (FLAG 0-7) and does not stop the running plugin (FLAG 0-8)", async () => {
    const running = loadedPlugin({ id: "newp" });
    running.initialized = true;
    running.status = Plugin.PLUGIN_STATUS_LOADED;
    let deinits = 0;
    running.deinit = async () => { deinits++; };
    const { req } = setupUpload("module.exports = { getPluginModule: () => ({}) };"); // no init()
    const res = fakeRes();
    await Plugin.upload(req, res, "newp");
    assert.equal(res.body.status, Common.STATUS_ERROR);
    assert.match(res.body.message, /Init not found/);
    assert.deepEqual(fs.readdirSync(Plugin.pluginsFolder), [], "sandbox removed");
    assert.equal(deinits, 0, "running plugin untouched");
    assert.equal(running.status, Plugin.PLUGIN_STATUS_LOADED);

    // a valid re-upload stops it (after validation)
    const ok = setupUpload(GOOD_MODULE);
    running.dbItem.save = async () => {};
    const res2 = fakeRes();
    await Plugin.upload(ok.req, res2, "newp");
    assert.equal(res2.body.status, Common.STATUS_OK);
    assert.equal(res2.body.id, "newp");
    assert.equal(deinits, 1);
});

test("updatePluginFolderIfNeeded with a missing plugin folder re-extracts without ENOENT (FLAG 0-6)", async () => {
    Plugin.pluginsFolder = path.join(env.root, "plugins");
    const p = new Plugin({ id: "gone", active: 1, packagehash: "h1" });
    p.pluginFolderPath = path.join(Plugin.pluginsFolder, "plugin_gone");
    Common.db = { Plugins: { findOne: async () => ({ package: Buffer.from("tgz"), packagehash: "h1" }) } };
    Plugin.buildPluginFolder = async () => ({ name: "gone" });
    const r = await p.updatePluginFolderIfNeeded();
    assert.deepEqual(r, { name: "gone" });
    assert.equal(fs.readFileSync(path.join(p.pluginFolderPath, "packagehash"), "utf-8"), "h1");
});

// ---------------------------------------------------------------- upgrades that drop admin pages (review #10)

test("upgrade to a version without admin entries removes the old admin copy (#10)", async () => {
    write(path.join(copyPath("admin", "up"), "main.js"), "old v2");
    write(path.join(copyPath("admin", "up"), "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
    write(path.join(copyPath("admin", "up"), ".hash"), "h");
    const moduleJS = makePluginSrc(env.root, { desk: {} });
    Static.folders.desktop = new Static("nubo-desktop-client", "desktop");
    Static.folders.desktop.buildFolder = async () => { env.builds.push({ dist: "desktop" }); };
    for (const staticPlugIns of [[], [{ staticFolder: "desktop", path: "../desk" }]]) {
        const p = makePlugin("up", staticPlugIns, moduleJS);
        await p.initStaticPlugins();
        await p.adminPagesDone;
        assert.deepEqual(p.adminPages, { status: "none" });
        assert.ok(!fs.existsSync(copyPath("admin", "up")));
    }
    assert.deepEqual(env.builds.filter((b) => b.dist !== "desktop").map((b) => b.dist), ["admin"],
        "the admin rebuilt once; nothing when there is no copy");
});

/** An installed plugin package whose init() returns `initResponse` */
function installedPlugin(id, initResponse, active = 1) {
    Plugin.pluginsFolder = path.join(env.root, "plugins");
    const dir = path.join(Plugin.pluginsFolder, `plugin_${id}`);
    write(path.join(dir, "packagehash"), "ph");
    write(path.join(dir, "package.json"), JSON.stringify({ name: id, main: "main.js" }));
    write(path.join(dir, "main.js"), `module.exports = { getPluginModule: () => ({ init: () => (${JSON.stringify(initResponse)}) }) };`);
    write(path.join(dir, "admin-next", "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
    write(path.join(dir, "admin-next", "main.js"), "export default {}");
    return new Plugin({ id, active, packagehash: "ph" });
}

test("init of a version without staticFoldersPlugins still removes the old copies (#10)", async () => {
    write(path.join(copyPath("admin", "nostatic"), "main.js"), "old v2");
    write(path.join(copyPath("admin", "nostatic"), "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
    write(path.join(copyPath("admin", "nostatic"), ".hash"), "h");
    const p = installedPlugin("nostatic", {});
    await p.init();
    await p.adminPagesDone;
    assert.equal(p.error, "");
    assert.deepEqual(p.adminPages, { status: "none" });
    assert.ok(!fs.existsSync(copyPath("admin", "nostatic")));
});

// ---------------------------------------------------------------- pending (review #11)

test("activate sets adminPages pending before the async init is sent (#11)", async () => {
    const p = loadedPlugin({ active: 0 });
    let atSend;
    Plugin.sendMessage = (msg) => { atSend = Plugin.plugins.cfg.adminPages; env.messages = [msg]; };
    const res = fakeRes();
    await Plugin.update("cfg", { params: { active: true } }, res);
    assert.equal(res.body.status, Common.STATUS_OK);
    assert.deepEqual(atSend, { status: "pending" });
    assert.deepEqual(p.adminPages, { status: "pending" });
    const r = fakeRes();
    await Plugin.getAll({}, r);
    assert.deepEqual(r.body.results[0].adminPages, { status: "pending" });
});

test("upload: a new plugin is listed as a pending stub until its init runs; a re-upload sets pending (#11)", async () => {
    Plugin.plugins = {};
    Plugin.pendingUploads.clear();
    const { req } = setupUpload(GOOD_MODULE);
    let atSend;
    Plugin.sendMessage = (msg) => {
        atSend = Plugin.pendingUploads.get(msg.pluginId) && Plugin.pendingUploads.get(msg.pluginId).adminPages;
    };
    await Plugin.upload(req, fakeRes());
    assert.deepEqual(atSend, { status: "pending" });
    const all = fakeRes();
    await Plugin.getAll({}, all);
    assert.deepEqual(all.body.results.map((r) => [r.id, r.active, r.adminPages.status]), [["newp", true, "pending"]]);
    const one = fakeRes();
    await Plugin.getPlugin("newp", {}, one);
    assert.equal(one.body.status, Common.STATUS_OK);
    assert.deepEqual(one.body.plugin.adminPages, { status: "pending" });

    // the init message clears the stub (here: the DB row is gone)
    Common.db = { Plugins: { findOne: async () => null } };
    await Plugin.handleMessage(JSON.stringify({ command: "init", pluginId: "newp" }));
    assert.equal(Plugin.pendingUploads.size, 0);

    // re-upload of an installed plugin
    const running = loadedPlugin({ id: "newp" });
    running.adminPages = { status: "ok" };
    running.deinit = async () => {};
    const again = setupUpload(GOOD_MODULE);
    running.dbItem.save = async () => {};
    let atSend2;
    Plugin.sendMessage = () => { atSend2 = Plugin.plugins.newp.adminPages; };
    await Plugin.upload(again.req, fakeRes(), "newp");
    assert.deepEqual(atSend2, { status: "pending" });
});

test("pending never stays: init of an inactive plugin, or one that fails, ends in none (#11)", async () => {
    const inactive = installedPlugin("inact", { staticFoldersPlugins: [{ staticFolder: "admin", path: "admin-next" }] }, 0);
    inactive.adminPages = { status: "pending" };
    await inactive.init();
    assert.deepEqual(inactive.adminPages, { status: "none" });

    const broken = new Plugin({ id: "broken", active: 1, packagehash: "x" });
    Plugin.pluginsFolder = path.join(env.root, "plugins");
    Common.db = { Plugins: { findOne: async () => null } };
    broken.adminPages = { status: "pending" };
    await broken.init();
    assert.equal(broken.status, Plugin.PLUGIN_STATUS_ERROR);
    assert.deepEqual(broken.adminPages, { status: "none" });
});

test("activated plugin: pending -> building -> ok through init (#11)", async () => {
    const p = installedPlugin("act", { staticFoldersPlugins: [{ staticFolder: "admin", path: "admin-next" }] });
    p.adminPages = { status: "pending" };
    const hold = gate();
    env.buildHook = async () => { await hold.p; };
    await p.init();
    assert.deepEqual(p.adminPages, { status: "building" });
    hold.open();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
});

// ---------------------------------------------------------------- nits (review #15)

test("errorText: stderr first, then stdout, last 20 relevant lines (npm noise and stack frames dropped)", () => {
    const stdout = ["> nubo-admin@1.0.0 build", "> vue-tsc -b && vite build", "transforming (12) src/main.ts",
        "vite v6 building for production..."].join("\n");
    const stderr = ["error during build:", "[vite]: Rollup failed to resolve import \"x\" from \"src/plugins/b/main.ts\".",
        "    at viteWarn (file:///node_modules/vite/dist/node/chunks/dep.js:1:1)",
        "npm error Lifecycle script `build` failed with error:", "npm error code 1"].join("\n");
    const text = Static.errorText(new commonUtils.ExecCmdError("Error: Command failed", null, stdout, stderr));
    assert.equal(text, [
        "error during build:",
        "[vite]: Rollup failed to resolve import \"x\" from \"src/plugins/b/main.ts\".",
        "vite v6 building for production...",
    ].join("\n"));
    const many = Array.from({ length: 30 }, (_, i) => `err ${i}`).join("\n");
    const t2 = Static.errorText(new commonUtils.ExecCmdError("x", null, "out", many)).split("\n");
    assert.equal(t2.length, 20);
    assert.equal(t2[0], "err 10");
    assert.equal(t2[19], "err 29");
});

test("buildEnv: PATH gets nodePath once and process.env is not changed", () => {
    const saved = { nodePath: Common.nodePath, PATH: process.env.PATH };
    try {
        Common.nodePath = "/opt/node24/bin";
        const e1 = Static.buildEnv();
        const e2 = Static.buildEnv();
        assert.equal(process.env.PATH, saved.PATH);
        assert.equal(e1.PATH, e2.PATH);
        assert.equal(e1.PATH.split(":").filter((p) => p === "/opt/node24/bin").length, 1);
        assert.ok(e1.PATH.startsWith("/opt/node24/bin:"));
    } finally {
        Common.nodePath = saved.nodePath;
        process.env.PATH = saved.PATH;
    }
});

test("two v2 admin entries of one plugin: the first is used, the second refused (no race on one folder)", async () => {
    const moduleJS = makePluginSrc(env.root, { first: { v2: true }, second: { v2: true } });
    const p = makePlugin("two", [
        { staticFolder: "admin", path: "../first" },
        { staticFolder: "admin", path: "../second" },
    ], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.match(fs.readFileSync(path.join(copyPath("admin", "two"), "main.js"), "utf-8"), /\/\/ first$/);
    assert.equal(env.builds.length, 1);
    assert.deepEqual(env.npm.map((c) => c.args[3]), ["two"]);
});

test("boot order: plugins initialised before the rest server started get their admin folders afterwards", async () => {
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("bootp", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    const q = new Plugin({ id: "inactivep", active: 0 }); // inactive: never initialised, no staticPlugIns
    Common.isRestServer = false;
    await p.initStaticPlugins(); // what init() does at boot: skipped, not the rest server yet
    assert.equal(p.staticPluginsInitialized, undefined);
    assert.deepEqual(p.adminPages, { status: "none" });
    Common.isRestServer = true;
    const saved = Plugin.plugins;
    Plugin.plugins = { bootp: p, inactivep: q };
    try {
        await Plugin.initStaticPluginsAfterRestServerStart();
        assert.deepEqual(p.adminPages, { status: "building" });
        await p.adminPagesDone;
        assert.deepEqual(p.adminPages, { status: "ok" });
        assert.ok(fs.existsSync(path.join(copyPath("admin", "bootp"), "main.js")));
        // a second call (or a later init) does not set it up twice
        await Plugin.initStaticPluginsAfterRestServerStart();
        assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["bootp"] }]);
        assert.deepEqual(q.adminPages, { status: "none" });
    } finally {
        Plugin.plugins = saved;
    }
});

// ---------------------------------------------------------------- several REST workers (branch review should-fix 1)

/** A fake Redis with the commands AdminPagesStore uses (promise API, PX expiry) */
function fakeRedis() {
    const kv = new Map();
    const hashes = new Map();
    const live = (k) => {
        const e = kv.get(k);
        if (e && e.exp && e.exp < Date.now()) {
            kv.delete(k);
            return null;
        }
        return e || null;
    };
    return {
        kv, hashes,
        async get(k) { const e = live(k); return e ? e.v : null; },
        async mget(keys) { return keys.map((k) => { const e = live(k); return e ? e.v : null; }); },
        async set(k, v, px, ms) { kv.set(k, { v, exp: px === "PX" ? Date.now() + ms : 0 }); return "OK"; },
        async del(k) { kv.delete(k); hashes.delete(k); return 1; },
        async hset(k, f, v) { if (!hashes.has(k)) { hashes.set(k, new Map()); } hashes.get(k).set(f, v); return 1; },
        async hgetall(k) { const h = hashes.get(k); return h && h.size ? Object.fromEntries(h) : null; },
        async hdel(k, f) { const h = hashes.get(k); if (h) { h.delete(f); } return 1; },
        async pexpire() { return 1; },
    };
}

/**
 * Two REST workers of one installation in this test process: each has its own Plugin.plugins / pendingUploads and
 * ownership; they share the static folders on disk and the (fake) Redis. Messages sent on the "plugin" channel are
 * queued and delivered to every worker by deliver().
 */
function twoWorkers() {
    const redis = fakeRedis();
    AdminPagesStore.backend = redis;
    const mk = (name, owner) => ({ name, owner, plugins: {}, pendingUploads: new Map() });
    const w = { redis, A: mk("A", true), B: mk("B", false), queue: [] };
    let current = null;
    w.as = async (worker, fn) => {
        assert.equal(current, null, "one worker at a time");
        current = worker;
        StaticOwner.override = () => worker.owner;
        Plugin.plugins = worker.plugins;
        Plugin.pendingUploads = worker.pendingUploads;
        try {
            return await fn();
        } finally {
            current = null;
        }
    };
    Plugin.sendMessage = (msg) => { w.queue.push(JSON.stringify(msg)); };
    w.deliver = async (order = [w.B, w.A]) => {
        const msgs = w.queue.splice(0);
        for (const m of msgs) {
            for (const worker of order) {
                await w.as(worker, () => Plugin.handleMessage(m));
            }
        }
    };
    w.get = (worker, id) => w.as(worker, async () => {
        const all = fakeRes();
        await Plugin.getAll({}, all);
        const one = fakeRes();
        await Plugin.getPlugin(id, {}, one);
        const fromAll = (all.body.results || []).find((r) => r.id === id);
        return { all: fromAll ? fromAll.adminPages : undefined, one: one.body.plugin ? one.body.plugin.adminPages : undefined };
    });
    Plugin.pluginsLoaded = true;
    return w;
}

/** The DB row of an installed plugin package (installedPlugin) as handleMessage's findOne returns it */
function dbRowOf(id, active) {
    const row = { id, active, packagehash: "ph", version: "1", name: id, description: "" };
    row.save = async () => {};
    return row;
}

test("two workers: only the owner copies and builds; the non-owner's GET sees pending, building, ok", async () => {
    const w = twoWorkers();
    installedPlugin("dual", { staticFoldersPlugins: [{ staticFolder: "admin", path: "admin-next" }] }, 0);
    const row = dbRowOf("dual", 0);
    Common.db = { Plugins: { findOne: async () => row } };
    for (const worker of [w.A, w.B]) {
        await w.as(worker, async () => { worker.plugins.dual = new Plugin(dbRowOf("dual", 0)); });
    }
    const hold = gate();
    env.buildHook = async () => { await hold.p; };

    // the admin activates the plugin through worker B (not the owner)
    await w.as(w.B, async () => {
        const res = fakeRes();
        await Plugin.update("dual", { params: { active: true } }, res);
        assert.equal(res.body.status, Common.STATUS_OK);
    });
    row.active = 1;
    assert.deepEqual(await w.get(w.A, "dual"), { all: { status: "pending" }, one: { status: "pending" } }, "worker A sees B's pending");

    // B runs the init first: no copy, no build, no status change
    await w.as(w.B, () => Plugin.handleMessage(w.queue[0]));
    assert.ok(!fs.existsSync(copyPath("admin", "dual")));
    assert.deepEqual(env.builds, []);
    assert.deepEqual(env.npm, []);
    assert.deepEqual(await w.get(w.B, "dual"), { all: { status: "pending" }, one: { status: "pending" } });

    // the owner runs it: copy, check, build
    await w.as(w.A, () => Plugin.handleMessage(w.queue.shift()));
    assert.deepEqual(await w.get(w.B, "dual"), { all: { status: "building" }, one: { status: "building" } });
    hold.open();
    await w.A.plugins.dual.adminPagesDone;
    assert.equal(w.B.plugins.dual.adminPagesDone, null, "B never queued static work");
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["dual"] }]);
    assert.deepEqual(env.npm.map((c) => c.args[3]), ["dual"]);
    for (const worker of [w.A, w.B]) {
        assert.deepEqual(await w.get(worker, "dual"), { all: { status: "ok" }, one: { status: "ok" } }, `worker ${worker.name}`);
    }

    // deactivate through B: only the owner removes the copy (and rebuilds); both report none
    env.builds = [];
    await w.as(w.B, () => Plugin.update("dual", { params: { active: false } }, fakeRes()));
    row.active = 0;
    await w.as(w.B, () => Plugin.handleMessage(w.queue[0]));
    assert.ok(fs.existsSync(copyPath("admin", "dual")), "B leaves the copy alone");
    await w.as(w.A, () => Plugin.handleMessage(w.queue.shift()));
    await waitFor(() => !fs.existsSync(copyPath("admin", "dual")));
    await Static.folders["admin"]._building;
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: [] }]);
    for (const worker of [w.A, w.B]) {
        assert.deepEqual(await w.get(worker, "dual"), { all: { status: "none" }, one: { status: "none" } });
    }
});

test("two workers: a new upload on the non-owner is listed by both with the owner's status; pending expires after 10 min", async () => {
    const w = twoWorkers();
    const { req } = setupUpload(GOOD_MODULE);
    Plugin.pluginsLoaded = true;
    await w.as(w.B, () => Plugin.upload(req, fakeRes()));
    // A has not run the init yet: it lists B's stub
    assert.deepEqual(await w.get(w.A, "newp"), { all: { status: "pending" }, one: { status: "pending" } });
    await w.as(w.A, async () => {
        const all = fakeRes();
        await Plugin.getAll({}, all);
        assert.deepEqual(all.body.results.map((r) => [r.id, r.active, r.name]), [["newp", true, "newp"]]);
        assert.equal(all.body.results[0].at, undefined);
    });
    // the owner progresses while A still lists the stub: the stub shows the shared status
    await AdminPagesStore.set("newp", { status: "building" });
    assert.deepEqual(await w.get(w.B, "newp"), { all: { status: "building" }, one: { status: "building" } });

    // nobody runs the init (message lost): after 10 min the stub is gone and the status reads none
    const old = Date.now() - AdminPagesStore.PENDING_TTL_MS - 1000;
    await AdminPagesStore.set("newp", { status: "pending" });
    const rec = JSON.parse(w.redis.kv.get("plugin_adminPages_newp").v);
    w.redis.kv.get("plugin_adminPages_newp").v = JSON.stringify(Object.assign(rec, { at: old }));
    const h = w.redis.hashes.get("plugin_pendingUploads");
    h.set("newp", JSON.stringify(Object.assign(JSON.parse(h.get("newp")), { at: old })));
    w.B.pendingUploads.get("newp").at = old;
    for (const worker of [w.A, w.B]) {
        await w.as(worker, async () => {
            const all = fakeRes();
            await Plugin.getAll({}, all);
            assert.deepEqual(all.body.results, [], `worker ${worker.name}: expired stub not listed`);
        });
    }
    assert.equal(w.redis.hashes.get("plugin_pendingUploads").size, 0, "expired stub dropped");
    assert.deepEqual(await AdminPagesStore.get("newp"), { status: "none" }, "expired pending reads none");
    assert.equal(AdminPagesStore.ttlOf("pending"), 10 * 60 * 1000);
});

test("two workers: an upload whose init finds no DB row is dropped everywhere; a lookup error leaves only the TTL", async () => {
    const w = twoWorkers();
    const { req } = setupUpload(GOOD_MODULE);
    await w.as(w.B, () => Plugin.upload(req, fakeRes()));
    Common.db = { Plugins: { findOne: async () => { throw new Error("db down"); } } };
    await w.deliver();
    assert.equal(w.B.pendingUploads.size, 0, "local stub removed even when the lookup throws");
    assert.ok(w.redis.hashes.get("plugin_pendingUploads").has("newp"), "shared stub left to its TTL");
    w.queue.push(JSON.stringify({ command: "init", pluginId: "newp" }));
    Common.db = { Plugins: { findOne: async () => null } };
    await w.deliver();
    assert.ok(!w.redis.hashes.get("plugin_pendingUploads") || !w.redis.hashes.get("plugin_pendingUploads").has("newp"));
    assert.equal(await AdminPagesStore.get("newp"), null);
});

test("a non-owner worker's moduleInit never cleans staging or unbuilt copies, and never builds or changes src/plugins", async () => {
    const stagedFile = path.join(Static.srcRootFolder, Static.STAGING, "admin", "x-123", "main.js");
    write(stagedFile, "staged by the owner");
    write(path.join(copyPath("admin", "unbuilt"), "main.js"), "moved in by the owner, not built yet");
    StaticOwner.override = () => false;
    Common.rootDir = env.root;
    const folders = Static.folders;
    Static.moduleLoaded = false;
    Static.folders = {};
    try {
        await Static.moduleInit();
        assert.equal(Static.moduleLoaded, true, "serves at once");
        assert.deepEqual(Object.keys(Static.folders), [], "no folder objects, no build queue");
    } finally {
        Static.folders = folders;
    }
    assert.ok(fs.existsSync(stagedFile));
    assert.ok(fs.existsSync(copyPath("admin", "unbuilt")));
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const r = await Static.addPluginToStaticFolder("admin", path.join(path.dirname(moduleJS), "../admin-next"), "unbuilt");
    assert.equal(r.ok, false);
    assert.match(r.message, /not the process that owns the static folders/);
    await Static.removePluginFromFolders(["admin"], "unbuilt");
    assert.ok(fs.existsSync(copyPath("admin", "unbuilt")));
    assert.deepEqual(env.builds, []);
    assert.deepEqual(env.npm, []);
});

test("owner failover: the replacement owner's startup rewrites every status left by the old owner", async () => {
    const w = twoWorkers();
    // the old owner died in the middle of a build: its record says building, its copy has no .hash
    await AdminPagesStore.set("fo", { status: "building" });
    await AdminPagesStore.set("gone", { status: "ok" });
    write(path.join(copyPath("admin", "fo"), "main.js"), "half done");
    write(path.join(copyPath("admin", "gone"), "main.js"), "of a plugin now inactive");
    write(path.join(copyPath("admin", "gone"), "nubo-admin-plugin.json"), JSON.stringify({ apiVersion: 2 }));
    write(path.join(copyPath("admin", "gone"), ".hash"), "h");
    // the new owner (fresh process) boots: plugins load before the rest server starts, then their folders are set up
    const C = { name: "C", owner: true, plugins: {}, pendingUploads: new Map() };
    const fo = installedPlugin("fo", { staticFoldersPlugins: [{ staticFolder: "admin", path: "admin-next" }] });
    const gone = installedPlugin("gone", { staticFoldersPlugins: [{ staticFolder: "admin", path: "admin-next" }] }, 0);
    await w.as(C, async () => {
        Common.isRestServer = false;
        await fo.init();
        await gone.init();
        assert.deepEqual(await AdminPagesStore.get("fo"), { status: "building" }, "nothing written before the rest server starts");
        Common.isRestServer = true;
        await Plugin.initStaticPluginsAfterRestServerStart();
    });
    await fo.adminPagesDone;
    await gone.adminPagesDone;
    assert.deepEqual(await w.get(w.B, "fo"), { all: undefined, one: undefined }, "B does not know the plugins (no init sent)");
    assert.deepEqual(await AdminPagesStore.get("fo"), { status: "ok" });
    assert.deepEqual(await AdminPagesStore.get("gone"), { status: "none" });
    assert.ok(!fs.existsSync(copyPath("admin", "gone")));
    assert.ok(fs.existsSync(path.join(copyPath("admin", "fo"), ".hash")), "re-copied, checked, built");
});

test("owner: single process (no cluster) owns; a cluster worker owns only with NUBO_STATIC_OWNER=1; daemon never", () => {
    StaticOwner.override = null;
    assert.equal(StaticOwner.isOwnerProcess(), true);
    assert.equal(StaticOwner.isOwner(), true);
    Common.isDaemonProcess = true;
    assert.equal(StaticOwner.isOwner(), false);
    Common.isDaemonProcess = false;
    Common.isRestServer = false;
    assert.equal(StaticOwner.isOwner(), false);
    Common.isRestServer = true;
    const script = path.join(env.root, "cluster-owner.js");
    fs.writeFileSync(script, `
        const cluster = require("cluster");
        if (cluster.isPrimary) {
            const seen = [];
            for (const v of ["1", "0"]) {
                cluster.fork({ NUBO_STATIC_OWNER: v }).on("message", (m) => { seen.push(m); if (seen.length === 2) { console.log(JSON.stringify(seen.sort())); process.exit(0); } });
            }
        } else {
            process.send(process.env.NUBO_STATIC_OWNER + ":" + (cluster.isWorker && process.env.NUBO_STATIC_OWNER === "1"));
            setTimeout(() => process.exit(0), 50);
        }`);
    const r = require("child_process").spawnSync(process.execPath, [script], { encoding: "utf-8", timeout: 10000 });
    assert.equal(r.stdout.trim(), JSON.stringify(["0:false", "1:true"]));
    // the master gives ownership to its first worker and to the replacement of an owner that exited
    const src = fs.readFileSync(path.join(__dirname, "../src/multithreadserver.js"), "utf-8");
    assert.match(src, /forkWorker\(i === 0\)/);
    assert.match(src, /forkWorker\(wasStaticOwner\)/);
});

// ---------------------------------------------------------------- build timeout kills the process tree (should-fix 4)

function alive(pid) {
    try {
        process.kill(pid, 0);
    } catch (err) {
        return false;
    }
    try {
        return fs.readFileSync(`/proc/${pid}/stat`, "utf-8").split(") ")[1][0] !== "Z"; // a zombie is dead
    } catch (err) {
        return false;
    }
}

/** node -e script: starts a grandchild (sleep 30, its own stdio), writes its pid, then waits; ignoreTerm: SIGTERM ignored */
function treeScript(pidFile, ignoreTerm) {
    return `
        const c = require("child_process").spawn("sleep", ["30"], { stdio: "ignore" });
        require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
        ${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""}
        console.log("started");
        setInterval(() => {}, 1000);`;
}

test("a timed-out command's whole process group is killed: the grandchild does not outlive it", async () => {
    const pidFile = path.join(env.root, "grandchild.pid");
    const t0 = Date.now();
    await assert.rejects(Static.execWithTimeout("fake build", process.execPath, ["-e", treeScript(pidFile, false)], {}, 500),
        (err) => err.timedOut === true && /fake build timed out/.test(err.message) && /started/.test(err.stdout));
    const pid = Number(fs.readFileSync(pidFile, "utf-8"));
    await waitFor(() => !alive(pid), 2000);
    assert.ok(Date.now() - t0 < Static.KILL_GRACE_MS, "SIGTERM was enough: no grace wait");
});

test("a timed-out command that ignores SIGTERM gets SIGKILL after the grace period, with its group", async () => {
    Static.KILL_GRACE_MS = 300;
    const pidFile = path.join(env.root, "grandchild.pid");
    const t0 = Date.now();
    await assert.rejects(Static.execWithTimeout("stubborn", process.execPath, ["-e", treeScript(pidFile, true)], {}, 400),
        (err) => err.timedOut === true);
    const took = Date.now() - t0;
    assert.ok(took >= 650 && took < 5000, `took ${took} ms`);
    const pid = Number(fs.readFileSync(pidFile, "utf-8"));
    await waitFor(() => !alive(pid), 2000);
});

test("execCmd killTree: success and failure keep execCmd's result shape", async () => {
    const ok = await commonUtils.execCmd(process.execPath, ["-e", "console.log('out'); console.error('err')"], { killTree: true, timeout: 5000 });
    assert.deepEqual(ok, { stdout: "out\n", stderr: "err\n" });
    await assert.rejects(commonUtils.execCmd(process.execPath, ["-e", "console.error('bad'); process.exit(3)"], { killTree: true }),
        (err) => err instanceof commonUtils.ExecCmdError && err.err.code === 3 && err.err.killed === false && err.stderr === "bad\n");
    await assert.rejects(commonUtils.execCmd("/nonexistent/cmd", [], { killTree: true }), (err) => err instanceof commonUtils.ExecCmdError);
});

// ---------------------------------------------------------------- nits (branch review #12)

test("upload refuses a scoped package id with a clear message", async () => {
    Plugin.plugins = {};
    const { req, created } = setupUpload(GOOD_MODULE);
    const build = Plugin.buildPluginFolder;
    Plugin.buildPluginFolder = async (...args) => Object.assign(await build(...args), { name: "@corp/x" });
    const res = fakeRes();
    await Plugin.upload(req, res);
    assert.equal(res.body.status, Common.STATUS_ERROR);
    assert.match(res.body.message, /plugin id must be a plain npm name/);
    assert.deepEqual(created, []);
    assert.deepEqual(fs.readdirSync(Plugin.pluginsFolder), [], "sandbox removed");
});
