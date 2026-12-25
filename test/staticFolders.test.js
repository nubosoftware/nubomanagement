"use strict";

/**
 * Tests for src/staticFolders.js: folder list (one admin, SysAid 13821 M6), the rebuild hash, background admin
 * build, startup cleanup (admin-next leftover, unbuilt and v1 plugin copies), npm ci when node_modules is stale,
 * the build swap and the no-cache admin pages.
 *
 * Run with:  node --test --test-force-exit test/staticFolders.test.js
 */

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const nodestatic = require("@nubosoftware/node-static");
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

/** Run fn with Static's module state saved and restored */
async function withModuleState(fn) {
    const saved = {
        rootDir: Common.rootDir, init: Static.prototype.init, rebuild: Static.prototype.isRebuildNeeded,
        build: Static.prototype.buildFolder, loaded: Static.moduleLoaded, folders: Static.folders,
        events: Static.waitEvents, srcRoot: Static.srcRootFolder, staticFolder: Static.staticFolder,
        webServer: Static.webServer, adminNext: Common.adminNext,
    };
    Common.rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "static-root-"));
    Static.moduleLoaded = false;
    Static.folders = {};
    Static.waitEvents = [];
    try {
        await fn(Common.rootDir);
    } finally {
        await Static.backgroundInit;
        Static.prototype.init = saved.init;
        Static.prototype.isRebuildNeeded = saved.rebuild;
        Static.prototype.buildFolder = saved.build;
        Common.rootDir = saved.rootDir;
        Common.adminNext = saved.adminNext;
        Static.moduleLoaded = saved.loaded;
        Static.folders = saved.folders;
        Static.waitEvents = saved.events;
        Static.srcRootFolder = saved.srcRoot;
        Static.staticFolder = saved.staticFolder;
        Static.webServer = saved.webServer;
        Static.backgroundInit = null;
    }
}

test("folderList: one admin entry (exclude next/), desktop and portal; a stale adminNext setting is ignored", () => {
    const saved = Common.adminNext;
    const savedRoot = Static.srcRootFolder;
    Common.adminNext = true;
    Static.srcRootFolder = tmpTree({ "nubo-admin/a": "a", "nubo-desktop-client/a": "a", "nubo-portal/a": "a" });
    try {
        const list = Static.folderList();
        assert.deepEqual(list, [
            { src: "nubo-admin", dist: "admin", exclude: ["next"] },
            { src: "nubo-desktop-client", dist: "desktop" },
            { src: "nubo-portal", dist: "portal", optional: true },
        ]);
        assert.equal(Static.adminNextFolder, undefined);
        assert.equal(Static.adminNextTurnedOnAtRuntime, undefined);
        assert.equal(Static.ADMIN_NEXT, undefined);
    } finally {
        Common.adminNext = saved;
        Static.srcRootFolder = savedRoot;
    }
});

test("folderList: the portal is skipped (logged once, no error) when static-src/nubo-portal is missing", () => {
    const savedRoot = Static.srcRootFolder;
    const savedLogged = Static.skippedLogged;
    const savedInfo = Static.__logger.info;
    const infos = [];
    Static.__logger.info = (msg) => { infos.push(String(msg)); };
    Static.skippedLogged = new Set();
    Static.srcRootFolder = tmpTree({ "nubo-admin/a": "a", "nubo-desktop-client/a": "a" });
    try {
        const expected = [
            { src: "nubo-admin", dist: "admin", exclude: ["next"] },
            { src: "nubo-desktop-client", dist: "desktop" },
        ];
        assert.deepEqual(Static.folderList(), expected);
        assert.deepEqual(Static.folderList(), expected);
        assert.equal(infos.filter((m) => m.includes("nubo-portal")).length, 1, "logged once");
        // the required folders are not skipped when missing (their build reports the error, as before)
        Static.srcRootFolder = tmpTree({ "x": "x" });
        assert.deepEqual(Static.folderList().map((d) => d.dist), ["admin", "desktop"]);
    } finally {
        Static.__logger.info = savedInfo;
        Static.skippedLogged = savedLogged;
        Static.srcRootFolder = savedRoot;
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

test("moduleInit sets moduleLoaded and notifies waiters before the admin finishes building", async () => {
    await withModuleState(async () => {
        let releaseAdmin;
        const adminGate = new Promise((r) => { releaseAdmin = r; });
        const inited = [];
        Static.prototype.init = async function () {
            inited.push(this.dist);
            if (this.dist === "admin") {
                await adminGate; // simulates a slow npm ci + checks + build
            }
            this.status = Static.STATIC_STATUS_LOADED;
        };
        try {
            const waiter = Static.waitForModuleInit(5000);
            await Static.moduleInit(); // must resolve although the admin is still building
            assert.equal(Static.moduleLoaded, true);
            assert.equal(await waiter, true);
            assert.deepEqual(inited, ["desktop", "admin"], "desktop in the foreground, then the admin in the background");
            assert.equal(Static.folders.admin.status, Static.STATIC_STATUS_BUILD, "still building");
            assert.equal(Static.folders["admin-next"], undefined);
            releaseAdmin();
            await Static.backgroundInit;
            assert.equal(Static.folders.admin.status, Static.STATIC_STATUS_LOADED);
        } finally {
            releaseAdmin();
        }
    });
});

test("a failing admin build is logged as STATIC_STATUS_ERROR and does not affect moduleLoaded", async () => {
    await withModuleState(async () => {
        Static.prototype.isRebuildNeeded = async function () { return this.dist === "admin"; };
        Static.prototype.buildFolder = async function () { throw new Error("npm ci failed"); };
        await Static.moduleInit();
        assert.equal(Static.moduleLoaded, true);
        await Static.backgroundInit;
        assert.equal(Static.folders.admin.status, Static.STATIC_STATUS_ERROR);
        assert.equal(Static.folders.desktop.status, Static.STATIC_STATUS_LOADED);
    });
});

test("moduleInit (owner) removes the old static/html/admin-next build; idempotent", async () => {
    await withModuleState(async (root) => {
        Static.prototype.init = async function () { this.status = Static.STATIC_STATUS_LOADED; };
        const leftover = path.join(root, "static", "html", "admin-next", "assets", "index-old.js");
        fs.mkdirSync(path.dirname(leftover), { recursive: true });
        fs.writeFileSync(leftover, "old preview");
        fs.mkdirSync(path.join(root, "static", "html", "admin"), { recursive: true });
        fs.writeFileSync(path.join(root, "static", "html", "admin", "index.html"), "served");
        await Static.moduleInit();
        await Static.backgroundInit;
        assert.ok(!fs.existsSync(path.join(root, "static", "html", "admin-next")));
        assert.ok(fs.existsSync(path.join(root, "static", "html", "admin", "index.html")), "the admin is not touched");
        // a second start finds nothing to remove
        Static.moduleLoaded = false;
        await Static.moduleInit();
        await Static.backgroundInit;
        assert.equal(Static.moduleLoaded, true);
    });
});

// ---------------------------------------------------------------- npm ci when node_modules is stale

function lockOf(packages) {
    return JSON.stringify({ name: "nubo-admin", lockfileVersion: 3, packages: Object.assign({ "": { name: "nubo-admin" } }, packages) });
}

function hiddenOf(packages) {
    return JSON.stringify({ name: "nubo-admin", lockfileVersion: 3, packages });
}

const LOCK = {
    "node_modules/vue": { version: "3.5.13" },
    "node_modules/vite": { version: "8.0.0", dev: true },
    "node_modules/@rolldown/binding-darwin-arm64": { version: "1.0.0", optional: true },
};
const INSTALLED = {
    "node_modules/vue": { version: "3.5.13" },
    "node_modules/vite": { version: "8.0.0", dev: true },
};

test("nodeModulesStale: missing node_modules, missing/old .package-lock.json, versions; optional bindings may be absent", async () => {
    let root = tmpTree({ "package-lock.json": lockOf(LOCK) });
    assert.match(await Static.nodeModulesStale(root), /node_modules missing/);

    root = tmpTree({ "package-lock.json": lockOf(LOCK), "node_modules/vue/package.json": "{}" });
    assert.match(await Static.nodeModulesStale(root), /no \.package-lock\.json/, "Vue 2 era node_modules from npm install");

    root = tmpTree({ "package-lock.json": lockOf(LOCK), "node_modules/.package-lock.json": hiddenOf(INSTALLED) });
    assert.equal(await Static.nodeModulesStale(root), null, "fresh: the optional darwin binding is not installed");

    root = tmpTree({ "package-lock.json": lockOf(LOCK),
        "node_modules/.package-lock.json": hiddenOf(Object.assign({}, INSTALLED, { "node_modules/vue": { version: "2.7.16" } })) });
    assert.match(await Static.nodeModulesStale(root), /stale \(node_modules\/vue 2\.7\.16/);

    root = tmpTree({ "package-lock.json": lockOf(LOCK),
        "node_modules/.package-lock.json": hiddenOf(Object.assign({}, INSTALLED, { "node_modules/vue-cli-service": { version: "5.0.0" } })) });
    assert.match(await Static.nodeModulesStale(root), /vue-cli-service/, "a package the lock does not have");

    root = tmpTree({ "package-lock.json": lockOf(LOCK),
        "node_modules/.package-lock.json": hiddenOf({ "node_modules/vue": { version: "3.5.13" } }) });
    assert.match(await Static.nodeModulesStale(root), /node_modules\/vite missing/);

    root = tmpTree({ "node_modules/x/package.json": "{}" });
    assert.equal(await Static.nodeModulesStale(root), null, "no lock: nothing to compare with");
});

test("ensureNodeModules: npm ci only for the admin and only when stale", async () => {
    const savedExec = Static.execWithTimeout;
    const calls = [];
    Static.execWithTimeout = async (what, cmd, args, opts) => { calls.push({ what, args, cwd: opts.cwd }); return { stdout: "", stderr: "" }; };
    const savedRoot = Static.srcRootFolder;
    const savedStatic = Static.staticFolder;
    try {
        Static.srcRootFolder = fs.mkdtempSync(path.join(os.tmpdir(), "static-src-"));
        Static.staticFolder = fs.mkdtempSync(path.join(os.tmpdir(), "static-"));
        const admin = new Static("nubo-admin", "admin", ["next"]);
        const desktop = new Static("nubo-desktop-client", "desktop");
        fs.mkdirSync(admin.srcPath, { recursive: true });
        fs.writeFileSync(path.join(admin.srcPath, "package-lock.json"), lockOf(LOCK));
        fs.mkdirSync(path.join(admin.srcPath, "node_modules"));
        await admin.ensureNodeModules({});
        assert.deepEqual(calls.map((c) => c.args), [["ci"]], "stale (no .package-lock.json) -> npm ci");
        assert.equal(calls[0].cwd, admin.srcPath);
        fs.writeFileSync(path.join(admin.srcPath, "node_modules", ".package-lock.json"), hiddenOf(INSTALLED));
        await admin.ensureNodeModules({});
        assert.equal(calls.length, 1, "fresh -> no npm ci");
        fs.mkdirSync(desktop.srcPath, { recursive: true });
        await desktop.ensureNodeModules({});
        assert.equal(calls.length, 1, "never for desktop");
    } finally {
        Static.execWithTimeout = savedExec;
        Static.srcRootFolder = savedRoot;
        Static.staticFolder = savedStatic;
    }
});

// ---------------------------------------------------------------- build swap

test("installBuild replaces the served folder: old Vue 2 assets are gone, no staging folders left", async () => {
    const savedRoot = Static.srcRootFolder;
    const savedStatic = Static.staticFolder;
    try {
        Static.srcRootFolder = fs.mkdtempSync(path.join(os.tmpdir(), "static-src-"));
        Static.staticFolder = fs.mkdtempSync(path.join(os.tmpdir(), "static-"));
        const admin = new Static("nubo-admin", "admin", ["next"]);
        for (const f of ["index.html", "js/app.1234.js", "css/app.5678.css", ".hash"]) {
            fs.mkdirSync(path.dirname(path.join(admin.distPath, f)), { recursive: true });
            fs.writeFileSync(path.join(admin.distPath, f), "vue2");
        }
        const built = tmpTree({ "index.html": "new", "assets/index-abc.js": "new" });
        await admin.installBuild(built);
        const files = [];
        const walk = (d, rel = "") => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                if (e.isDirectory()) {
                    walk(path.join(d, e.name), `${rel}${e.name}/`);
                } else {
                    files.push(`${rel}${e.name}`);
                }
            }
        };
        walk(admin.distPath);
        assert.deepEqual(files.sort(), ["assets/index-abc.js", "index.html"]);
        assert.deepEqual(fs.readdirSync(path.join(Static.staticFolder, "html")), ["admin"], "no .admin.new / .admin.old left");
        // a first build (no served folder yet) works too
        fs.rmSync(admin.distPath, { recursive: true });
        await admin.installBuild(built);
        assert.equal(fs.readFileSync(path.join(admin.distPath, "index.html"), "utf-8"), "new");
    } finally {
        Static.srcRootFolder = savedRoot;
        Static.staticFolder = savedStatic;
    }
});

// ---------------------------------------------------------------- startup purge of plugin copies

test("_startup (admin) removes copies without .hash and copies without an apiVersion 2 manifest; desktop keeps its copies", async () => {
    const savedRoot = Static.srcRootFolder;
    const savedStatic = Static.staticFolder;
    try {
        Static.srcRootFolder = fs.mkdtempSync(path.join(os.tmpdir(), "static-src-"));
        Static.staticFolder = fs.mkdtempSync(path.join(os.tmpdir(), "static-"));
        const admin = new Static("nubo-admin", "admin", ["next"]);
        const desktop = new Static("nubo-desktop-client", "desktop");
        const put = (folder, id, files) => {
            for (const [name, content] of Object.entries(files)) {
                const p = path.join(folder.pluginPath(id), name);
                fs.mkdirSync(path.dirname(p), { recursive: true });
                fs.writeFileSync(p, content);
            }
        };
        const v2 = JSON.stringify({ apiVersion: 2 });
        put(admin, "good", { "main.ts": "x", "nubo-admin-plugin.json": v2, ".hash": "h1" });
        put(admin, "unbuilt", { "main.ts": "x", "nubo-admin-plugin.json": v2 });
        put(admin, "vue2", { "main.js": "import appData from '../../modules/appData'", ".hash": "h2" });
        put(admin, "v1manifest", { "main.js": "x", "nubo-admin-plugin.json": JSON.stringify({ apiVersion: 1 }), ".hash": "h3" });
        put(admin, "badmanifest", { "main.js": "x", "nubo-admin-plugin.json": "{nope", ".hash": "h4" });
        put(desktop, "dplug", { "main.js": "x", ".hash": "h5" });
        put(desktop, "dunbuilt", { "main.js": "x" });
        await admin._startup();
        await desktop._startup();
        assert.deepEqual(fs.readdirSync(path.join(admin.srcPath, "src", "plugins")), ["good"]);
        assert.deepEqual([...admin.tree.keys()], ["good"]);
        assert.deepEqual(fs.readdirSync(path.join(desktop.srcPath, "src", "plugins")).sort(), ["dplug", "dunbuilt"]);
    } finally {
        Static.srcRootFolder = savedRoot;
        Static.staticFolder = savedStatic;
    }
});

// ---------------------------------------------------------------- no-cache admin pages

test("noCachePage: the admin's index (and .html pages) only", () => {
    assert.equal(Static.noCachePage("/html/admin/"), "/html/admin/index.html");
    assert.equal(Static.noCachePage("/html/admin/?x=1"), "/html/admin/index.html");
    assert.equal(Static.noCachePage("/html/admin/index.html"), "/html/admin/index.html");
    assert.equal(Static.noCachePage("/html/admin/msal-redirect.html"), "/html/admin/msal-redirect.html");
    assert.equal(Static.noCachePage("/html/admin/assets/index-abc.js"), null);
    assert.equal(Static.noCachePage("/html/admin/../desktop/index.html"), null);
    assert.equal(Static.noCachePage("/html/desktop/index.html"), null);
    assert.equal(Static.noCachePage("/html/admin"), null, "node-static redirects it to /html/admin/");
    assert.equal(Static.noCachePage("/html/admin/%E0%A4%A.html"), null, "bad encoding");
});

test("serve: the admin's index.html is sent with Cache-Control no-cache, hashed assets keep max-age=3600", async () => {
    const saved = { webServer: Static.webServer };
    const root = tmpTree({ "html/admin/index.html": "<html>new</html>", "html/admin/assets/index-abc.js": "js" });
    Static.webServer = new nodestatic.Server(root, { cache: 3600 });
    const server = http.createServer((req, res) => Static.serve(req, res));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const get = (p) => new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: server.address().port, path: p }, (res) => {
            let body = "";
            res.on("data", (c) => { body += c; });
            res.on("end", () => resolve({ status: res.statusCode, cc: res.headers["cache-control"], body }));
        }).on("error", reject);
    });
    try {
        let r = await get("/html/admin/");
        assert.equal(r.status, 200);
        assert.equal(r.cc, "no-cache");
        assert.equal(r.body, "<html>new</html>");
        r = await get("/html/admin/index.html");
        assert.equal(r.cc, "no-cache");
        r = await get("/html/admin/assets/index-abc.js");
        assert.equal(r.status, 200);
        assert.equal(r.cc, "max-age=3600");
        r = await get("/html/admin/missing.html");
        assert.equal(r.status, 404);
    } finally {
        server.close();
        Static.webServer = saved.webServer;
    }
});

// ---------------------------------------------------------------- web portal pages (SysAid 13793)

test("noCachePage: the portal's index (and .html pages) too", () => {
    assert.equal(Static.noCachePage("/html/portal/"), "/html/portal/index.html");
    assert.equal(Static.noCachePage("/html/portal/?x=1"), "/html/portal/index.html");
    assert.equal(Static.noCachePage("/html/portal/index.html"), "/html/portal/index.html");
    assert.equal(Static.noCachePage("/html/portal/msal-redirect.html"), "/html/portal/msal-redirect.html");
    assert.equal(Static.noCachePage("/html/portal/assets/index-abc.js"), null);
    assert.equal(Static.noCachePage("/html/portal/../admin/index.html"), null);
    assert.equal(Static.noCachePage("/html/portal"), null, "node-static redirects it to /html/portal/");
    assert.equal(Static.noCachePage("/html/portalx/index.html"), null);
});

test("PORTAL_CSP: the portal's meta CSP (frame-ancestors only works as a header), img-src blob:, no form-action", () => {
    const csp = Static.PORTAL_CSP;
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /img-src 'self' blob:/);
    assert.doesNotMatch(csp, /form-action/);
    const index = path.join(__dirname, "..", "static-src", "nubo-portal", "index.html");
    if (fs.existsSync(index)) {
        const m = fs.readFileSync(index, "utf8").match(/http-equiv="Content-Security-Policy" content="([^"]*)"/);
        assert.ok(m, "the portal index.html has a CSP meta");
        assert.equal(csp, m[1], "header = the portal's meta CSP");
    }
});

test("serve: portal HTML gets CSP + nosniff + no-cache; portal assets and admin pages get no CSP", async () => {
    const saved = { webServer: Static.webServer };
    const root = tmpTree({
        "html/portal/index.html": "<html>portal</html>",
        "html/portal/msal-redirect.html": "<html></html>",
        "html/portal/assets/index-abc.js": "js",
        "html/admin/index.html": "<html>admin</html>",
    });
    Static.webServer = new nodestatic.Server(root, { cache: 3600 });
    const server = http.createServer((req, res) => Static.serve(req, res));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const get = (p) => new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: server.address().port, path: p }, (res) => {
            let body = "";
            res.on("data", (c) => { body += c; });
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on("error", reject);
    });
    try {
        for (const p of ["/html/portal/", "/html/portal/index.html", "/html/portal/msal-redirect.html"]) {
            const r = await get(p);
            assert.equal(r.status, 200, p);
            assert.equal(r.headers["content-security-policy"], Static.PORTAL_CSP, p);
            assert.equal(r.headers["x-content-type-options"], "nosniff", p);
            assert.equal(r.headers["cache-control"], "no-cache", p);
        }
        let r = await get("/html/portal/");
        assert.equal(r.body, "<html>portal</html>");
        r = await get("/html/portal/assets/index-abc.js");
        assert.equal(r.status, 200);
        assert.equal(r.headers["content-security-policy"], undefined);
        assert.equal(r.headers["cache-control"], "max-age=3600");
        r = await get("/html/admin/");
        assert.equal(r.headers["content-security-policy"], undefined, "admin unchanged");
        assert.equal(r.headers["cache-control"], "no-cache");
        r = await get("/html/portal/missing.html");
        assert.equal(r.status, 404);
    } finally {
        server.close();
        Static.webServer = saved.webServer;
    }
});
