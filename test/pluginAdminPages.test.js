"use strict";

/**
 * Tests for plugin admin pages (SysAid 13821 M5): manifest routing (old admin vs admin-next), the adminPages status,
 * the per-plugin check + per-folder build queue in src/staticFolders.js, and the plugin REST changes in src/plugin.js
 * (upload reply id, config-only POST, FLAGs 0-6/0-7/0-8). No npm runs: buildFolder is stubbed per folder and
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
            adminNext: Common.adminNext, isRestServer: Common.isRestServer, isDaemonProcess: Common.isDaemonProcess,
            srcRoot: Static.srcRootFolder, staticFolder: Static.staticFolder, folders: Static.folders,
            loaded: Static.moduleLoaded, events: Static.waitEvents, slice: Static.MODULE_WAIT_SLICE_MS,
            plugins: Plugin.plugins, pluginsLoaded: Plugin.pluginsLoaded, pluginsFolder: Plugin.pluginsFolder,
            sendMessage: Plugin.sendMessage, buildPluginFolder: Plugin.buildPluginFolder, db: Common.db,
            logAdminEvent: eventLog.logAdminEvent,
        },
        builds: [],
        npm: [],
        checkResult: () => ({ stdout: "ok" }),
    };
    Common.adminNext = true;
    Common.isRestServer = true;
    Common.isDaemonProcess = false;
    Static.srcRootFolder = path.join(root, "static-src");
    Static.staticFolder = path.join(root, "static");
    const admin = new Static("nubo-admin", "admin", ["next"]);
    const next = new Static("nubo-admin/next", "admin-next");
    write(path.join(next.srcPath, "package.json"), JSON.stringify({ scripts: { build: "x", "check:plugin": "y" } }));
    fs.mkdirSync(path.join(next.srcPath, "node_modules"), { recursive: true });
    fs.mkdirSync(admin.srcPath, { recursive: true });
    for (const f of [admin, next]) {
        f.buildFolder = async () => {
            env.builds.push({ dist: f.dist, plugins: listPlugins(f) });
            if (env.buildHook) {
                await env.buildHook(f);
            }
        };
    }
    Static.folders = { admin, "admin-next": next };
    Static.moduleLoaded = true;
    Static.waitEvents = [];
    commonUtils.execCmd = async (cmd, args, opts) => {
        if (cmd === "npm") {
            env.npm.push({ args, cwd: opts && opts.cwd });
            if (args[0] === "run" && args[1] === "check:plugin") {
                const r = env.checkResult(args[3]);
                if (r.fail) {
                    throw new commonUtils.ExecCmdError("Error: Command failed", new Error("exit 1"), r.stdout || "", r.stderr || "");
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

afterEach(() => {
    const s = env.saved;
    commonUtils.execCmd = realExecCmd;
    Common.adminNext = s.adminNext;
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

test("v2 folder: copied to admin-next only, checked, one admin-next build, status building -> ok", async () => {
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    assert.deepEqual(p.adminPages, { status: "building" });
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.ok(fs.existsSync(path.join(copyPath("admin-next", "appx"), "main.js")));
    assert.ok(fs.existsSync(path.join(copyPath("admin-next", "appx"), ".hash")));
    assert.ok(!fs.existsSync(copyPath("admin", "appx")));
    assert.deepEqual(env.builds, [{ dist: "admin-next", plugins: ["appx"] }]);
    assert.deepEqual(env.npm.map((c) => c.args), [["run", "check:plugin", "--", "appx"]]);
    assert.equal(env.npm[0].cwd, Static.folders["admin-next"].srcPath);
});

test("no manifest: old admin as today, status needsMigration", async () => {
    const moduleJS = makePluginSrc(env.root, { admin: {} });
    const p = makePlugin("oldp", [{ staticFolder: "admin", path: "../admin" }], moduleJS);
    await p.initStaticPlugins();
    assert.deepEqual(p.adminPages, { status: "needsMigration" });
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "needsMigration" });
    assert.ok(fs.existsSync(path.join(copyPath("admin", "oldp"), "main.js")));
    assert.ok(!fs.existsSync(copyPath("admin-next", "oldp")));
    assert.deepEqual(env.builds, [{ dist: "admin", plugins: ["oldp"] }]);
    assert.equal(env.npm.length, 0, "no check for the old admin");
});

test("invalid manifest or apiVersion 1: treated as v1", async () => {
    for (const manifest of ["{not json", JSON.stringify({ apiVersion: "2" }), JSON.stringify({ apiVersion: 1 })]) {
        const dir = path.join(env.root, `m${env.builds.length}`);
        write(path.join(dir, "nubo-admin-plugin.json"), manifest);
        const route = await Static.routeStaticPlugin("admin", dir, "x");
        assert.deepEqual(route, { folder: "admin", admin: true, apiVersion: 1 });
    }
    assert.deepEqual(await Static.routeStaticPlugin("desktop", env.root, "x"), { folder: "desktop", admin: false, apiVersion: 1 });
});

test("v2 with adminNext off: not copied anywhere, status none with a message", async () => {
    Common.adminNext = false;
    delete Static.folders["admin-next"];
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.equal(p.adminPages.status, "none");
    assert.match(p.adminPages.message, /adminNext/);
    assert.ok(!fs.existsSync(copyPath("admin", "appx")));
    assert.deepEqual(env.builds, []);
});

test("two admin entries (v1 + v2): each routed by its own manifest, status from the v2 entry", async () => {
    const moduleJS = makePluginSrc(env.root, { admin: {}, "admin-next": { v2: true } });
    const p = makePlugin("both", [
        { staticFolder: "admin", path: "../admin" },
        { staticFolder: "admin", path: "../admin-next" },
    ], moduleJS);
    await p.initStaticPlugins();
    assert.deepEqual(p.adminPages, { status: "building" });
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.match(fs.readFileSync(path.join(copyPath("admin", "both"), "main.js"), "utf-8"), /\/\/ admin$/);
    assert.match(fs.readFileSync(path.join(copyPath("admin-next", "both"), "main.js"), "utf-8"), /\/\/ admin-next$/);
    assert.deepEqual(env.builds.map((b) => b.dist).sort(), ["admin", "admin-next"]);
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

test("check failure: copy and .hash removed, buildFailed with the first 20 lines, console still builds", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `src/plugins/bad/main.ts(${i + 1},1): error TS2304`);
    env.checkResult = (id) => (id === "bad" ? { fail: true, stdout: lines.join("\n") } : { stdout: "ok" });
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("bad", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.equal(p.adminPages.status, "buildFailed");
    assert.equal(p.adminPages.message.split("\n").length, 20);
    assert.equal(p.adminPages.message.split("\n")[0], lines[0]);
    assert.ok(!fs.existsSync(copyPath("admin-next", "bad")), "copy removed (with its .hash)");
    assert.deepEqual(env.builds, [{ dist: "admin-next", plugins: [] }], "console built without the plugin");

    // the next init retries (no stale hash saying "already up to date")
    env.checkResult = () => ({ stdout: "ok" });
    const p2 = makePlugin("bad", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p2.initStaticPlugins();
    await p2.adminPagesDone;
    assert.deepEqual(p2.adminPages, { status: "ok" });
});

test("missing check:plugin script: check skipped, build runs", async () => {
    write(path.join(Static.folders["admin-next"].srcPath, "package.json"), JSON.stringify({ scripts: { build: "x" } }));
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "ok" });
    assert.equal(env.npm.length, 0);
    assert.equal(env.builds.length, 1);
});

test("admin-next full build failure: copy removed, buildFailed, console rebuilt without it (FLAG 0-2)", async () => {
    let n = 0;
    env.buildHook = async (f) => {
        if (f.dist === "admin-next" && n++ === 0) {
            throw new commonUtils.ExecCmdError("Error: Command failed", null, "vite build\nerror: boom", "");
        }
    };
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.deepEqual(p.adminPages, { status: "buildFailed", message: "vite build\nerror: boom" });
    assert.ok(!fs.existsSync(copyPath("admin-next", "appx")));
    await Static.folders["admin-next"]._building;
    assert.deepEqual(env.builds, [{ dist: "admin-next", plugins: ["appx"] }, { dist: "admin-next", plugins: [] }]);
});

test("old admin full build failure: copy kept but its .hash removed so the next add retries (FLAG 0-2)", async () => {
    env.buildHook = async () => { throw new Error("vue-cli failed"); };
    const moduleJS = makePluginSrc(env.root, { admin: {} });
    const r = await Static.addPluginToStaticFolder("admin", path.join(path.dirname(moduleJS), "../admin"), "oldp");
    assert.equal(r.ok, false);
    assert.equal(r.message, "vue-cli failed");
    assert.ok(fs.existsSync(path.join(copyPath("admin", "oldp"), "main.js")));
    assert.ok(!fs.existsSync(path.join(copyPath("admin", "oldp"), ".hash")));
    env.buildHook = null;
    const r2 = await Static.addPluginToStaticFolder("admin", path.join(path.dirname(moduleJS), "../admin"), "oldp");
    assert.equal(r2.ok, true);
    assert.equal(r2.upToDate, undefined, "rebuilt, not 'already up to date'");
    assert.equal(env.builds.length, 2);
});

// ---------------------------------------------------------------- queue

test("build queue: one build at a time, pending requests coalesce into one build (FLAG 0-3)", async () => {
    const folder = Static.folders["admin-next"];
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
    await new Promise((r) => setImmediate(r));
    const waiting = [folder.queueBuild("a"), folder.queueBuild("b"), folder.queueBuild()];
    assert.ok(folder.buildFor("a"), "a is in the pending build");
    g.open();
    const results = await Promise.all([first, ...waiting]);
    assert.ok(results.every((r) => r.ok));
    assert.equal(env.builds.length, 2, "1 running + 1 coalesced");
    assert.equal(maxRunning, 1);
    assert.equal(folder._building, null);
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
    const moduleJS = makePluginSrc(env.root, { admin: {} });
    const add = Static.addPluginToStaticFolder("admin", path.join(path.dirname(moduleJS), "../admin"), "late");
    await new Promise((r) => setTimeout(r, 70));
    Static.moduleLoaded = true;
    const r = await add;
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(path.join(copyPath("admin", "late"), "main.js")));
});

// ---------------------------------------------------------------- removal

test("deactivate: the copy is removed from whichever admin folder holds it; only that folder rebuilds", async () => {
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    env.builds = [];
    await Static.removePluginFromStaticFolder("admin", "appx");
    assert.ok(!fs.existsSync(copyPath("admin-next", "appx")));
    assert.deepEqual(env.builds, [{ dist: "admin-next", plugins: [] }]);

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

test("upgrade v1 -> v2 only: the stale old-admin copy is removed", async () => {
    const moduleJS = makePluginSrc(env.root, { "admin-next": { v2: true } });
    write(path.join(copyPath("admin", "appx"), "main.js"), "old");
    const p = makePlugin("appx", [{ staticFolder: "admin", path: "../admin-next" }], moduleJS);
    await p.initStaticPlugins();
    await p.adminPagesDone;
    assert.ok(!fs.existsSync(copyPath("admin", "appx")));
    assert.ok(fs.existsSync(copyPath("admin-next", "appx")));
    assert.deepEqual(env.builds.map((b) => b.dist).sort(), ["admin", "admin-next"]);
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
