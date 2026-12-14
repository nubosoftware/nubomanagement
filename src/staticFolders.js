"use strict";

var Common = require('./common.js');
var logger = Common.getLogger(__filename);
const _ = require('underscore');
const fs = require('fs').promises;
const fss = require('fs');
var crypto = require('crypto');
const path = require('path');
const commonUtils = require('./commonUtils.js');
const nodestatic = require('@nubosoftware/node-static');
const { Subject } = require('await-notify');
const StaticOwner = require('./staticOwner.js');





/**
 * Management of static folders that server admin and desktop web client.
 *
 * Only the process that owns the static folders (staticOwner.js: the single rest server, or the cluster worker the
 * master marked with NUBO_STATIC_OWNER=1) creates the folder objects, cleans the staging folder, builds, and adds or
 * removes plugin copies. Every other REST worker only serves the built folders (moduleInit marks the module loaded
 * at once); addPluginToStaticFolder / removePluginFromFolders refuse to run there.
 */
 class Static {


    static defaultFolders = [
        {
            src: 'nubo-admin',
            dist: 'admin',
            // the new admin app lives in nubo-admin/next and is built separately
            exclude: ['next']
        },
        {
            src: 'nubo-desktop-client',
            dist: 'desktop'
        }
    ];
    static adminNextFolder = { src: 'nubo-admin/next', dist: 'admin-next' };

    /**
     * Folders to build and serve: the defaults, plus admin-next when Settings.json has adminNext: true
     */
    static folderList() {
        const list = [...Static.defaultFolders];
        if (Common.adminNext === true) {
            list.push(Static.adminNextFolder);
        }
        return list;
    }

    static moduleLoaded = false;
    /** Settings adminNext when the module was loaded (null: not loaded): admin-next exists only if it was on */
    static adminNextAtBoot = null;
    static adminNextWarned = false;
    static folders = {};
    static srcRootFolder;
    static staticFolder;
    static webServer;

    initialized = false;
    dist;
    src;
    srcPath;
    distPath;
    status;

    static STATIC_STATUS_BUILD = 0;
    static STATIC_STATUS_ERROR = 1;
    static STATIC_STATUS_LOADED = 2;


    /**
     * Constructor
     * @param {*} dbItem
     */
    constructor(src,dist,exclude = []) {
        this.src = src;
        this.exclude = exclude;
        this.dist = dist;
        this.srcPath = path.join(Static.srcRootFolder,src);
        this.distPath = path.join(Static.staticFolder,'html',dist);
        this.tag = `[Static_${dist}]`;
        this.status = Static.STATIC_STATUS_BUILD;
        this.initialized = false;
        // build queue (see queueBuild): every change of src/plugins and every build runs inside it, one at a time
        this._pending = null; // next batch: { items: Map<pluginId, item>, build, init, waiters }
        this._current = null; // running batch (same shape)
        this._building = null; // promise of the drain loop
        this._started = false; // _startup done
        this._initNeedsBuild = false;
        /** plugin copies in src/plugins: id -> {hash, committed}; committed = its .hash is written (it was in a successful build) */
        this.tree = new Map();
        /** plugin copies in the build being served: id -> hash */
        this.served = new Map();
        /** plugins refused by their check or blamed for a failed build: id -> message */
        this.failures = new Map();
        /** result of the last build attempt that settled the folder: {ok, message} (null: none yet) */
        this.lastBuild = null;
    }

    /**
     * Initialize the static folder. Build it if needed
     */
    async init(){
        try {
            logger.info(`${this.tag} init`);
            // through the build queue: it checks the hash (isRebuildNeeded) and builds when needed; a plugin added
            // meanwhile waits for (and coalesces after) this build
            const r = await this.queueBuild({ init: true });
            if (!r.ok) {
                throw new Error(r.message);
            }
            logger.info(`${this.tag} init. Folder is ready!`);
            this.status = Static.STATIC_STATUS_LOADED;

        } catch (err) {
            logger.error(`${this.tag} init error: ${err}`,err);
            this.status = Static.STATIC_STATUS_ERROR;
        }
    }

    /**
     * Check if source folder changed so we will need to rebuild the dist folder
     * @returns
     */
    async isRebuildNeeded() {
        try {
            let hashPath = path.join(this.distPath,".hash");
            if (! await Static.fileExists(hashPath)) {
                return true;
            }
            let existingHash = (await fs.readFile(hashPath,"utf-8")).trim();
            let currentHash = await Static.computeMetaHash(this.srcPath, null, this.exclude);
            if (currentHash == existingHash) {
                logger.info(`${this.tag} isRebuildNeeded. hash of src folder (${currentHash}) is the same as dist hash (${existingHash})`);
                return false;
            } else {
                logger.info(`${this.tag} isRebuildNeeded. hash of src folder (${currentHash}) is not the same as dist hash (${existingHash})`);
                return true;
            }

            // if (existingHash.trim() == this.dbItem.packagehash) {
        } catch (err) {
            logger.error(`${this.tag} isRebuildNeeded error: ${err}`,err);
            return true;
        }
    }

    /**
     * Build folder using npm run build and copy it to the dist path. Call it only from the build queue
     * (_tryBuild), which runs one build at a time and writes the hash files once the build succeeded.
     * Throws on failure (a timeout is reported as "timed out").
     */
    async buildFolder() {
        const env = Static.buildEnv();
        logger.info(`${this.tag} buildFolder. Building web app...`);
        await this.ensureNodeModules(env);
        let {stdout , stderr} = await Static.execWithTimeout("npm run build", "npm",["run","build"],{  cwd: this.srcPath, env}, Static.BUILD_TIMEOUT_MS);
        logger.info(`${this.tag} buildFolder. stdout: ${stdout}, stderr: ${stderr}`);
        // copy builded dist to dist folder
        await fs.mkdir(this.distPath,{recursive: true});
        const builtPath = path.join(this.srcPath,"dist");
        await commonUtils.execCmd('cp',["-aT",builtPath,this.distPath]);
        logger.info(`${this.tag} buildFolder. Folder built.`);
    }

    /**
     * Write the dist .hash: the hash of the source folder the served build was made from
     */
    async writeDistHash() {
        let currentHash = await Static.computeMetaHash(this.srcPath, null, this.exclude);
        await fs.mkdir(this.distPath,{recursive: true});
        await fs.writeFile(path.join(this.distPath,".hash"),currentHash,"utf-8");
        logger.info(`${this.tag} dist hash: ${currentHash}`);
    }

    /**
     * commonUtils.execCmd with a timeout that kills the command's whole process group (killTree: npm and the
     * sh / vue-tsc / vite it started; SIGTERM, then SIGKILL after KILL_GRACE_MS), so a timed-out build never runs on
     * next to the next one in the same folder. A command killed by the timeout throws an ExecCmdError whose message
     * says "<what> timed out after N min" (errorText puts it first).
     */
    static async execWithTimeout(what, cmd, args, opts, timeoutMs) {
        try {
            return await commonUtils.execCmd(cmd, args, Object.assign({}, opts,
                { timeout: timeoutMs, killTree: true, killGraceMs: Static.KILL_GRACE_MS }));
        } catch (err) {
            if (err instanceof commonUtils.ExecCmdError && err.err && err.err.killed) {
                const mins = Math.round(timeoutMs / 60000);
                const e = new commonUtils.ExecCmdError(`${what} timed out after ${mins} min`, err.err, err.stdout, err.stderr);
                e.timedOut = true;
                throw e;
            }
            throw err;
        }
    }


    /**
     * Utility function to check if file/folder exists
     * @param {*} filepath
     * @returns
     */
    static async fileExists(filepath) {
        try {
            await fs.access(filepath);
            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * Utility function to recuresivle calculate hash of folder
     * @param {*} folder
     * @param {*} inputHash
     * @param {string[]} exclude - names skipped at the top level of folder (node_modules, dist and .git are always skipped)
     * @returns
     */
    static async computeMetaHash(folder, inputHash = null, exclude = []) {
        const hash = inputHash ? inputHash : crypto.createHash('sha256');
        const info = await fs.readdir(folder, { withFileTypes: true });
        // construct a string from the modification date, the filename and the filesize
        const skip = new Set(['node_modules', 'dist', '.git', ...exclude]);
        for (let item of info) {
            if (skip.has(item.name)) {
                continue;
            }
            const fullPath = path.join(folder, item.name);
            if (item.isFile()) {
                const statInfo = await fs.stat(fullPath);
                // compute hash string name:size:mtime
                const fileInfo = `${fullPath}:${statInfo.size}:${statInfo.mtimeMs}`;
                hash.update(fileInfo);
            } else if (item.isDirectory()) {
                // recursively walk sub-folders
                await Static.computeMetaHash(fullPath, hash);
            }
        }
        // if not being called recursively, get the digest and return it as the hash result
        if (!inputHash) {
            return hash.digest('hex');
        }
    }

    /**
     * Initialize module.
     * Load all static folders and compile if needed
     */
    static async moduleInit() {
        if (Static.moduleLoaded) {
            logger.info(`[Static:moduleInit] module already loaded`);
            return;
        }
        try {
            Static.srcRootFolder = path.join(Common.rootDir,'static-src');
            Static.staticFolder = path.join(Common.rootDir,'static');
            Static.webServer = new nodestatic.Server(Static.staticFolder, {
                cache: 3600
            });
            Static.adminNextAtBoot = Common.adminNext === true;
            if (!StaticOwner.isOwnerProcess()) {
                // another worker builds the folders and changes src/plugins: this one only serves them
                logger.info(`[Static:moduleInit] static folders are built by the owner process (${StaticOwner.ENV}); serving only`);
                Static.moduleLoaded = true;
                for (const event of Static.waitEvents) {
                    event.notify();
                }
                return;
            }
            // staged plugin copies left by a previous run (a copy moves into src/plugins only inside the build queue)
            await fs.rm(path.join(Static.srcRootFolder, Static.STAGING), { recursive: true, force: true }).catch((err) => {
                logger.warn(`[Static:moduleInit] cannot clean the plugin staging folder: ${err}`);
            });
            const adminNextDef = Static.adminNextFolder;
            // admin-next may need npm ci + a build: never hold up moduleLoaded (plugin installs into the old admin) for it
            const defs = Static.folderList();
            const background = defs.filter((def) => def.dist === adminNextDef.dist);
            for (const def of defs.filter((def) => def.dist !== adminNextDef.dist)) {
                let folder = new Static(def.src,def.dist,def.exclude);
                Static.folders[def.dist] = folder;
                await folder.init();
            }
            logger.info(`[Static:moduleInit] module loaded with ${Object.keys(Static.folders).length} folders`);
            Static.moduleLoaded = true;

            // notify all waiting events
            for (const event of Static.waitEvents) {
                event.notify();
            }

            // build the new admin in the background; init() logs errors and sets STATIC_STATUS_ERROR
            for (const def of background) {
                let folder = new Static(def.src,def.dist,def.exclude);
                Static.folders[def.dist] = folder;
                Static.backgroundInit = folder.init();
            }
        } catch (err) {
            logger.error(`[Static:moduleInit] error: ${err}`,err);
        }
    }

    static backgroundInit = null;

    static waitEvents = [];

    /**
     * Wait for module to be initialized
     * @param {*} timeout - timeout in ms
     * @returns true if module is loaded, false if timeout
     */
    static async waitForModuleInit(timeout) {
        if (Static.moduleLoaded) {
            return true;
        }
        const event = new Subject();
        Static.waitEvents.push(event);
        await event.wait(timeout);
        return Static.moduleLoaded;
    }


    /**
     * Wait until the module is loaded. The old admin (and desktop) build at boot can take minutes, so wait in
     * slices of MODULE_WAIT_SLICE_MS (logging each one) up to MODULE_WAIT_SLICES slices instead of giving up after 30 s.
     * @param {string} tag - log prefix
     * @returns true if the module is loaded
     */
    static async waitForModuleLoaded(tag) {
        for (let i = 0; i < Static.MODULE_WAIT_SLICES; i++) {
            if (await Static.waitForModuleInit(Static.MODULE_WAIT_SLICE_MS)) {
                return true;
            }
            logger.info(`${tag} static folders are still loading (a build is running); waiting`);
        }
        return Static.moduleLoaded;
    }

    static MODULE_WAIT_SLICE_MS = 30000;
    static MODULE_WAIT_SLICES = 60;

    static OLD_ADMIN = 'admin';
    static ADMIN_NEXT = 'admin-next';
    static ADMIN_MANIFEST = 'nubo-admin-plugin.json';
    static ERROR_LINES = 20;
    static CHECK_TIMEOUT_MS = 5 * 60 * 1000; // npm run check:plugin
    static BUILD_TIMEOUT_MS = 20 * 60 * 1000; // npm run build, npm ci
    static KILL_GRACE_MS = 10 * 1000; // after a timeout: SIGTERM to the process group, SIGKILL after this
    static STAGING = '.plugin-staging'; // <static-src>/.plugin-staging/<dist>/: staged plugin copies

    /**
     * Read the admin plugin manifest (nubo-admin-plugin.json) of a plugin's admin folder
     * @param {string} srcPath - the plugin's admin folder
     * @param {string} pluginId
     * @returns {Promise<{apiVersion: number}|null>} null when missing or invalid
     */
    static async readAdminManifest(srcPath, pluginId) {
        const manifestPath = path.join(srcPath, Static.ADMIN_MANIFEST);
        if (!await Static.fileExists(manifestPath)) {
            return null;
        }
        try {
            const manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"));
            if (!manifest || typeof manifest !== 'object' || typeof manifest.apiVersion !== 'number' || !isFinite(manifest.apiVersion)) {
                throw new Error('apiVersion must be a number');
            }
            return { apiVersion: manifest.apiVersion };
        } catch (err) {
            logger.warn(`[Static:readAdminManifest] plugin ${pluginId}: invalid ${Static.ADMIN_MANIFEST} (${err.message}); treating the folder as apiVersion 1`);
            return null;
        }
    }

    /**
     * Decide which static folder receives a plugin's static entry.
     * Entries declared as "admin" are routed by their manifest: apiVersion >= 2 -> admin-next (only when Settings
     * adminNext is on, else not installed: folder null), otherwise the old admin app.
     * @param {string} staticFolder - the folder the plugin declared
     * @param {string} srcPath
     * @param {string} pluginId
     * @returns {Promise<{folder: string|null, admin: boolean, apiVersion: number}>}
     */
    static async routeStaticPlugin(staticFolder, srcPath, pluginId) {
        if (staticFolder !== Static.OLD_ADMIN) {
            return { folder: staticFolder, admin: false, apiVersion: 1 };
        }
        const manifest = await Static.readAdminManifest(srcPath, pluginId);
        if (manifest && manifest.apiVersion >= 2) {
            if (Common.adminNext === true && Static.adminNextTurnedOnAtRuntime()) {
                return { folder: null, admin: true, apiVersion: manifest.apiVersion, message: Static.RESTART_MESSAGE };
            }
            return { folder: Common.adminNext === true ? Static.ADMIN_NEXT : null, admin: true, apiVersion: manifest.apiVersion };
        }
        return { folder: Static.OLD_ADMIN, admin: true, apiVersion: 1 };
    }

    static RESTART_MESSAGE = 'The new admin console was turned on (Settings adminNext) after management started: restart management to build it';

    /**
     * Settings adminNext is on now but was off when the module loaded: the admin-next folder does not exist until
     * management restarts. Logs a warning once.
     */
    static adminNextTurnedOnAtRuntime() {
        if (Common.adminNext !== true || Static.adminNextAtBoot !== false) {
            return false;
        }
        if (!Static.adminNextWarned) {
            Static.adminNextWarned = true;
            logger.warn(`[Static] Settings adminNext was turned on while management runs: the new admin console (admin-next) is built only at startup; restart management`);
        }
        return true;
    }

    /**
     * The relevant lines of a failed command (or of an error message) for a buildFailed status, at most `lines`:
     * the last relevant lines of stderr first (vite and npm report errors there), then the last relevant lines of
     * stdout (vue-tsc reports type errors there). npm boilerplate, "> script" headers, stack frames and vite
     * progress lines are dropped. A timeout puts "<what> timed out after N min" first.
     */
    static errorText(err, lines = Static.ERROR_LINES) {
        if (!(err instanceof commonUtils.ExecCmdError)) {
            const text = (err && err.message) ? err.message : `${err}`;
            return text.split("\n").filter((l) => l.trim() !== "").slice(0, lines).join("\n");
        }
        const relevant = (t) => `${t || ""}`.split("\n").filter((l) => l.trim() !== "" && !Static.isNoiseLine(l));
        const head = err.timedOut ? [err.message] : [];
        const room = Math.max(lines - head.length, 0);
        const errLines = relevant(err.stderr);
        const outLines = relevant(err.stdout);
        const fromErr = errLines.slice(Math.max(errLines.length - room, 0));
        const outRoom = room - fromErr.length;
        const fromOut = outRoom > 0 ? outLines.slice(Math.max(outLines.length - outRoom, 0)) : [];
        const all = [...head, ...fromErr, ...fromOut];
        if (!all.length) {
            return `${err.message}`.split("\n").filter((l) => l.trim() !== "").slice(0, lines).join("\n");
        }
        return all.join("\n");
    }

    /**
     * Output lines that never explain a failure
     */
    static isNoiseLine(line) {
        return /^\s*at\s/.test(line) || // stack frames
            /^npm (error|ERR!|warn|WARN|notice)\b/.test(line) || // npm's own report of the failed script
            /^\s*> /.test(line) || // "> nubo-admin@1.0.0 build" / "> vue-tsc -b && vite build"
            /^\s*(transforming|rendering chunks|computing gzip size)\b/.test(line) ||
            /^\s*\S+\s+\d+(\.\d+)? kB\b/.test(line); // vite's per-chunk size lines
    }

    /**
     * Path of a plugin's copy inside this static folder
     */
    pluginPath(pluginId) {
        return path.join(this.srcPath, "src", "plugins", pluginId);
    }

    /**
     * Folder of this static folder's staged copies (outside src: no build, check or folder hash sees it)
     */
    stagingPath() {
        return path.join(Static.srcRootFolder, Static.STAGING, this.dist);
    }

    /**
     * Where a new copy is held out of src/plugins while a failed build is attributed
     */
    holdPath(pluginId) {
        return path.join(this.stagingPath(), ".hold", pluginId);
    }

    /**
     * Run npm ci in admin-next when node_modules is missing
     */
    async ensureNodeModules(env) {
        if (this.src === Static.adminNextFolder.src && !await Static.fileExists(path.join(this.srcPath,"node_modules"))) {
            logger.info(`${this.tag} buildFolder. node_modules missing, running npm ci...`);
            await Static.execWithTimeout("npm ci", "npm",["ci"],{  cwd: this.srcPath, env}, Static.BUILD_TIMEOUT_MS);
        }
    }

    /**
     * Environment of npm builds and checks: a copy of process.env with Common.nodePath first in PATH (once)
     */
    static buildEnv() {
        const env = Object.assign({}, process.env);
        if (Common.nodePath) {
            const parts = (env.PATH || "").split(":").filter((p) => p !== "" && p !== Common.nodePath);
            env.PATH = [Common.nodePath, ...parts].join(":");
        }
        return env;
    }

    /**
     * Isolated check of one plugin's pages (admin-next): npm run check:plugin -- <pluginId>.
     * Skipped (ok) when the app has no check:plugin script. Never throws.
     * @returns {Promise<{ok: boolean, skipped?: boolean, message?: string}>}
     */
    async runPluginCheck(pluginId) {
        let scripts = {};
        try {
            scripts = JSON.parse(await fs.readFile(path.join(this.srcPath, "package.json"), "utf-8")).scripts || {};
        } catch (err) {
            logger.warn(`${this.tag} runPluginCheck. cannot read package.json: ${err}`);
        }
        if (!scripts["check:plugin"]) {
            logger.info(`${this.tag} check:plugin script missing; skipping the check of plugin ${pluginId}`);
            return { ok: true, skipped: true };
        }
        const env = Static.buildEnv();
        try {
            await this.ensureNodeModules(env);
            logger.info(`${this.tag} checking plugin ${pluginId}: npm run check:plugin -- ${pluginId}`);
            await Static.execWithTimeout(`npm run check:plugin -- ${pluginId}`, "npm", ["run", "check:plugin", "--", pluginId],
                { cwd: this.srcPath, env }, Static.CHECK_TIMEOUT_MS);
            logger.info(`${this.tag} plugin ${pluginId} passed check:plugin`);
            return { ok: true };
        } catch (err) {
            const message = Static.errorText(err);
            logger.error(`${this.tag} plugin ${pluginId} failed check:plugin; it is removed from the build:\n${message}`);
            return { ok: false, message };
        }
    }

    // ------------------------------------------------------------------ build queue
    //
    // Every change of src/plugins (a copy moved in, a copy removed) and every build of this folder happens inside
    // the queue's drain loop, one batch at a time, so a build or a check never sees a copy that is being written
    // or removed. A new copy is first staged outside src (stageCopy, slow and done outside the queue), then moved
    // in by the drain, checked there (admin-next: npm run check:plugin) before any build runs, and removed again
    // when its check fails. A plugin copy's .hash is written only once a build that includes it succeeded.
    //
    // Requests made while a batch runs coalesce into the next batch ("latest wins" per plugin id).
    // A queue call never rejects.

    /**
     * Request a build of this folder.
     * @param {{init?: boolean}} [opts] - init: the folder's init build: runs only when the source hash changed
     * @returns {Promise<{ok: boolean, message?: string}>} the batch's build result (ok when nothing had to build)
     */
    queueBuild(opts = {}) {
        const batch = this._batch();
        if (opts.init) {
            batch.init = true;
        } else {
            batch.build = true;
        }
        const p = new Promise((resolve) => batch.waiters.push(resolve));
        this._kick();
        return p;
    }

    /**
     * Queue a staged copy (see stageCopy) to replace the plugin's copy.
     * @param {string} pluginId
     * @param {string} stage - staged copy, moved into src/plugins by the drain loop
     * @param {string} hash - hash of the plugin's source folder (written as the copy's .hash after a good build)
     * @param {boolean} check - run check:plugin before any build includes the copy (admin-next)
     * @returns {Promise<{ok: boolean, message?: string}>} the plugin's state once its batch is done (stateOf)
     */
    queueAdd(pluginId, stage, hash, check) {
        const item = this._item(pluginId);
        if (item.action === 'add' && item.stage) {
            this._discardStage(item.stage);
        }
        Object.assign(item, { action: 'add', stage, hash, check: !!check });
        return this._waitItem(item, 'state');
    }

    /**
     * Queue the removal of the plugin's copy (the folder is rebuilt when it had one)
     * @returns {Promise<{ok: boolean, message?: string}>} the batch's build result
     */
    queueRemove(pluginId) {
        const item = this._item(pluginId);
        if (item.action === 'add' && item.stage) {
            this._discardStage(item.stage);
        }
        Object.assign(item, { action: 'remove', stage: null });
        return this._waitItem(item, 'build');
    }

    /**
     * Wait for every queued or running change, then report the plugin's state (its copy is already up to date)
     * @returns {Promise<{ok: boolean, message?: string}>}
     */
    queueEnsure(pluginId) {
        return this._waitItem(this._item(pluginId), 'state');
    }

    /**
     * The plugin's state in this folder:
     * - ok: its current copy is in the build being served;
     * - else the reason: its own check / build error, or the folder's last build error while its copy waits in the
     *   tree (a build that failed with no plugin to blame), or "Not installed".
     * @returns {{ok: boolean, message?: string}}
     */
    stateOf(pluginId) {
        const copy = this.tree.get(pluginId);
        if (copy && copy.hash && this.served.get(pluginId) === copy.hash) {
            return { ok: true };
        }
        if (this.failures.has(pluginId)) {
            return { ok: false, message: this.failures.get(pluginId) };
        }
        if (copy && this.lastBuild && !this.lastBuild.ok) {
            return { ok: false, message: this.lastBuild.message || 'Build failed' };
        }
        return { ok: false, message: copy ? 'Not built yet' : 'Not installed' };
    }

    /**
     * Is there (or will there be) a copy of this plugin in the folder
     */
    async hasCopy(pluginId) {
        if (this.tree.has(pluginId)) {
            return true;
        }
        for (const batch of [this._current, this._pending]) {
            if (batch && batch.items.has(pluginId)) {
                return true;
            }
        }
        return await Static.fileExists(this.pluginPath(pluginId));
    }

    /**
     * Copy a plugin's folder to a new staging folder (outside src). Removes the staging folder on failure.
     * @returns {Promise<string>} the staged copy
     */
    async stageCopy(pluginId, srcPath) {
        const root = this.stagingPath();
        await fs.mkdir(root, { recursive: true });
        const stage = await fs.mkdtemp(path.join(root, `${pluginId}-`));
        try {
            await commonUtils.execCmd('cp', ["-aT", srcPath, stage]);
        } catch (err) {
            await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
            throw err;
        }
        return stage;
    }

    _discardStage(stage) {
        fs.rm(stage, { recursive: true, force: true }).catch((err) => {
            logger.warn(`${this.tag} cannot remove staged copy ${stage}: ${err}`);
        });
    }

    _batch() {
        if (!this._pending) {
            this._pending = { items: new Map(), build: false, init: false, waiters: [] };
        }
        return this._pending;
    }

    _item(pluginId) {
        const batch = this._batch();
        let item = batch.items.get(pluginId);
        if (!item) {
            item = { id: pluginId, action: 'ensure', stage: null, hash: null, check: false, waiters: [] };
            batch.items.set(pluginId, item);
        }
        return item;
    }

    _waitItem(item, kind) {
        const p = new Promise((resolve) => item.waiters.push({ resolve, kind }));
        this._kick();
        return p;
    }

    _kick() {
        if (!this._building) {
            this._building = this._drainBuilds();
        }
    }

    async _drainBuilds() {
        try {
            while (this._pending) {
                const batch = this._pending;
                this._pending = null;
                this._current = batch;
                let outcome;
                try {
                    outcome = await this._runBatch(batch);
                } catch (err) {
                    const message = Static.errorText(err);
                    logger.error(`${this.tag} build queue error: ${message}`, err);
                    outcome = { ok: false, message };
                    await this._recoverBatch(batch, message);
                }
                for (const item of batch.items.values()) {
                    if (item.stage) {
                        await fs.rm(item.stage, { recursive: true, force: true }).catch(() => {});
                        item.stage = null;
                    }
                }
                this._current = null;
                this._settle(batch, outcome);
            }
        } catch (err) {
            // not reachable in practice (the batch errors are caught above); never leave a waiter hanging
            logger.error(`${this.tag} build queue error: ${err}`, err);
            for (const batch of [this._current, this._pending]) {
                if (batch) {
                    this._settle(batch, { ok: false, message: Static.errorText(err) });
                }
            }
            this._current = null;
            this._pending = null;
        } finally {
            this._building = null;
        }
    }

    _settle(batch, outcome) {
        const build = { ok: !!outcome.ok, message: outcome.message };
        for (const resolve of batch.waiters) {
            resolve(build);
        }
        for (const item of batch.items.values()) {
            let state;
            try {
                state = this.stateOf(item.id);
            } catch (err) {
                state = { ok: false, message: Static.errorText(err) };
            }
            for (const w of item.waiters) {
                w.resolve(w.kind === 'state' ? state : build);
            }
        }
    }

    /**
     * After an unexpected error in a batch: new copies of the batch whose state is unknown are removed (they may
     * be unchecked) and the folder is rebuilt in the next batch.
     */
    async _recoverBatch(batch, message) {
        this.lastBuild = { ok: false, message };
        try {
            let changed = false;
            for (const item of batch.items.values()) {
                if (item.action !== 'add') {
                    continue;
                }
                const copy = this.tree.get(item.id);
                if (!copy || !copy.committed) {
                    await fs.rm(this.pluginPath(item.id), { recursive: true, force: true });
                    await fs.rm(this.holdPath(item.id), { recursive: true, force: true });
                    this.tree.delete(item.id);
                    this.failures.set(item.id, message);
                    changed = true;
                }
            }
            if (changed) {
                this._batch().build = true;
            }
        } catch (err) {
            logger.error(`${this.tag} cannot recover from the build queue error: ${err}`, err);
        }
    }

    /**
     * Once per folder, before its first batch: read the plugin copies in src/plugins, remove (admin-next) any copy
     * without a .hash (it never was in a successful build, so it may be unchecked or partial: the plugin's next
     * init copies and checks it again), and decide whether the init build is needed.
     */
    async _startup() {
        if (this._started) {
            return;
        }
        const dir = path.join(this.srcPath, "src", "plugins");
        const tree = new Map();
        let entries = [];
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (err) {
            entries = [];
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            let hash = null;
            try {
                hash = (await fs.readFile(path.join(dir, entry.name, ".hash"), "utf-8")).trim() || null;
            } catch (err) {
                hash = null;
            }
            if (!hash && this.dist === Static.ADMIN_NEXT) {
                logger.warn(`${this.tag} the copy of plugin ${entry.name} has no .hash (it never was in a successful build); removing it until the plugin is checked again`);
                await fs.rm(path.join(dir, entry.name), { recursive: true, force: true });
                continue;
            }
            tree.set(entry.name, { hash, committed: !!hash });
        }
        this.tree = tree;
        const fresh = !(await this.isRebuildNeeded());
        this._initNeedsBuild = !fresh;
        this.served = new Map();
        if (fresh) {
            for (const [id, copy] of tree) {
                if (copy.committed) {
                    this.served.set(id, copy.hash);
                }
            }
        }
        this._started = true;
    }

    /**
     * One batch: removals, then new copies moved in (and checked), then one build when anything changed.
     * A failed admin-next build is attributed (_attribute); the old admin keeps the copies (without .hash, so the
     * next add retries).
     * @returns {Promise<{ok: boolean, message?: string}>}
     */
    async _runBatch(batch) {
        await this._startup();
        let dirty = batch.build || (batch.init && this._initNeedsBuild);
        if (batch.init) {
            this._initNeedsBuild = false;
        }
        const items = [...batch.items.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        for (const item of items) {
            if (item.action === 'remove') {
                this.failures.delete(item.id);
                if (await this._removeCopy(item.id)) {
                    logger.info(`${this.tag} plugin ${item.id} removed`);
                    dirty = true;
                }
            }
        }
        const added = [];
        for (const item of items) {
            if (item.action !== 'add') {
                continue;
            }
            const current = this.tree.get(item.id);
            if (current && current.committed && current.hash === item.hash) {
                continue; // already in place (the staged copy is dropped with the batch)
            }
            this.failures.delete(item.id);
            if (await this._removeCopy(item.id)) {
                dirty = true;
            }
            const target = this.pluginPath(item.id);
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.rename(item.stage, target);
            item.stage = null;
            this.tree.set(item.id, { hash: item.hash, committed: false });
            if (item.check) {
                const r = await this.runPluginCheck(item.id);
                if (!r.ok) {
                    await this._removeCopy(item.id);
                    this.failures.set(item.id, r.message);
                    continue;
                }
            }
            dirty = true;
            added.push(item.id);
        }
        if (!dirty) {
            return { ok: true };
        }
        const r = await this._tryBuild();
        if (r.ok || this.dist !== Static.ADMIN_NEXT) {
            return r;
        }
        return await this._attribute(added, r.message);
    }

    /**
     * Remove a plugin's copy from src/plugins
     * @returns {Promise<boolean>} true when there was one
     */
    async _removeCopy(pluginId) {
        const target = this.pluginPath(pluginId);
        const existed = this.tree.has(pluginId) || await Static.fileExists(target);
        await fs.rm(target, { recursive: true, force: true });
        this.tree.delete(pluginId);
        return existed;
    }

    /**
     * Build; on success write the .hash of every new copy, record the served copies and write the dist .hash.
     * @returns {Promise<{ok: boolean, message?: string}>}
     */
    async _tryBuild() {
        try {
            await this.buildFolder();
        } catch (err) {
            const message = Static.errorText(err);
            logger.error(`${this.tag} build failed:\n${message}`);
            this.lastBuild = { ok: false, message };
            return { ok: false, message };
        }
        for (const [id, copy] of this.tree) {
            if (!copy.committed && copy.hash) {
                await fs.writeFile(path.join(this.pluginPath(id), ".hash"), copy.hash, "utf-8");
                copy.committed = true;
            }
        }
        this.served = new Map();
        for (const [id, copy] of this.tree) {
            if (copy.hash) {
                this.served.set(id, copy.hash);
            }
        }
        await this.writeDistHash();
        this.lastBuild = { ok: true };
        return { ok: true };
    }

    /**
     * An admin-next build failed. Find the plugins that caused it, never blaming one that did not:
     * 1. hold this batch's new copies out of src/plugins and build without them;
     * 2. if that fails too, check every remaining copy (a core change can break a copy that passed before),
     *    remove the failing ones (blamed with their check output) and build again;
     * 3. if that still fails, the failure is not a plugin's: the held copies go back (they passed their check),
     *    and every plugin whose copy is in the tree reports the core error (stateOf);
     * 4. else add the held copies back one at a time (by id) and build: a copy whose build fails is removed and
     *    blamed with that build's error. The served build is the last successful one.
     * @param {string[]} added - the batch's new copies (each passed its check)
     * @param {string} message - the failed build's error
     */
    async _attribute(added, message) {
        const held = [];
        try {
            if (added.length) {
                await fs.mkdir(path.join(this.stagingPath(), ".hold"), { recursive: true });
            }
            for (const id of added) {
                await fs.rm(this.holdPath(id), { recursive: true, force: true });
                await fs.rename(this.pluginPath(id), this.holdPath(id));
                held.push({ id, hash: this.tree.get(id).hash });
                this.tree.delete(id);
            }
            if (held.length) {
                logger.info(`${this.tag} build failed; rebuilding without the new plugin copies (${added.join(", ")}) to find the cause`);
            }
            let base = held.length ? await this._tryBuild() : { ok: false, message };
            let checkedAll = false;
            if (!base.ok) {
                checkedAll = true;
                const bad = [];
                for (const id of [...this.tree.keys()].sort()) {
                    const r = await this.runPluginCheck(id);
                    if (!r.ok) {
                        await this._removeCopy(id);
                        this.failures.set(id, r.message);
                        bad.push(id);
                    }
                }
                if (bad.length) {
                    logger.info(`${this.tag} rebuilding without plugin(s) that fail their check: ${bad.join(", ")}`);
                    base = await this._tryBuild();
                }
            }
            if (!base.ok) {
                logger.error(`${this.tag} the build fails without any new plugin copy: not caused by a plugin; plugins in the folder report this error`);
                while (held.length) {
                    const h = held.shift();
                    await fs.rename(this.holdPath(h.id), this.pluginPath(h.id));
                    this.tree.set(h.id, { hash: h.hash, committed: false });
                }
                this.lastBuild = { ok: false, message: base.message };
                return { ok: false, message: base.message };
            }
            let kept = 0;
            const total = held.length;
            for (let i = 0; i < total; i++) {
                const h = held.shift();
                await fs.rename(this.holdPath(h.id), this.pluginPath(h.id));
                this.tree.set(h.id, { hash: h.hash, committed: false });
                // the tree is now exactly the one that failed: no need to build it again
                const sameAsFailed = !checkedAll && i === total - 1 && kept === i;
                const r = sameAsFailed ? { ok: false, message } : await this._tryBuild();
                if (r.ok) {
                    kept++;
                } else {
                    logger.error(`${this.tag} plugin ${h.id} breaks the build; it is removed:\n${r.message}`);
                    await this._removeCopy(h.id);
                    this.failures.set(h.id, r.message);
                }
            }
            // the tree is back to the last successful (served) build
            await this.writeDistHash();
            this.lastBuild = { ok: true };
            return { ok: true };
        } finally {
            // only after an fs error: drop what is still held
            for (const h of held) {
                await fs.rm(this.holdPath(h.id), { recursive: true, force: true }).catch(() => {});
                this.failures.set(h.id, 'Build queue error while checking this plugin');
            }
        }
    }

    /**
     * Add or update a plugin to a static folder
     * The static folder will be rebuilt if any file added or changed.
     * An "admin" entry is routed by its nubo-admin-plugin.json (see routeStaticPlugin).
     * A changed plugin folder is staged outside src and moved in by the build queue; admin-next checks it there
     * before any build includes it.
     * @param {*} staticFolder - the folder the plugin declared
     * @param {*} srcPath
     * @param {*} pluginName - the plugin id
     * @param {*} [route] - result of routeStaticPlugin (computed when missing)
     * @returns {Promise<{folder: string|null, admin: boolean, apiVersion: number, ok: boolean, upToDate?: boolean, message?: string}>}
     *   ok: the plugin's current copy is in the build being served (see stateOf)
     */
    static async addPluginToStaticFolder(staticFolder,srcPath,pluginName,route) {
        const tag = `[Static:addPluginToStaticFolder]`;
        if (!route) {
            route = await Static.routeStaticPlugin(staticFolder, srcPath, pluginName);
        }
        const res = { folder: route.folder, admin: route.admin, apiVersion: route.apiVersion, ok: false };
        try {
            logger.info(`${tag} adding plugin ${pluginName} to static folder ${staticFolder}, srcPath: ${srcPath}`);
            if (route.admin && route.apiVersion < 2) {
                logger.warn(`plugin ${pluginName}: admin pages use the old (Vue 2) admin API; migrate them (apiVersion 2)`);
            }
            if (!route.folder) {
                logger.info(`plugin ${pluginName}: apiVersion 2 admin pages not installed: ${route.message || 'the new admin console is off (Settings adminNext)'}`);
                res.message = route.message || "The new admin console is off (Settings adminNext)";
                return res;
            }
            if (!StaticOwner.isOwnerProcess()) {
                throw new Error('not the process that owns the static folders');
            }
            if (route.folder !== staticFolder) {
                logger.info(`${tag} plugin ${pluginName}: apiVersion ${route.apiVersion} admin pages go to static folder ${route.folder}`);
            }
            if (! await Static.waitForModuleLoaded(tag)) {
                throw new Error('module not loaded!');
            }
            let folder = Static.folders[route.folder];
            if (!folder) {
                throw new Error(`Static folder ${route.folder} not found.`);
            }
            let pluginPath = folder.pluginPath(pluginName);
            logger.info(`${tag} pluginPath: ${pluginPath}`);
            let currentPluginHash = "";
            const currentPluginHashPath = path.join(pluginPath,".hash");
            if (await Static.fileExists(currentPluginHashPath)) {
                currentPluginHash = (await fs.readFile(currentPluginHashPath,"utf-8")).trim();
            }
            logger.info(`${tag} currentPluginHash: ${currentPluginHash}`);
            let newPluginHash = await Static.computeMetaHash(srcPath);
            logger.info(`${tag} newPluginHash: ${newPluginHash}`);
            if (currentPluginHash === newPluginHash) {
                logger.info(`${tag} plugin ${pluginName} already up to date`);
                // wait for any queued/running build: ok only when the copy is in the build being served
                const r = await folder.queueEnsure(pluginName);
                return Object.assign(res, r, { upToDate: true });
            }
            const stage = await folder.stageCopy(pluginName, srcPath);
            // the queue moves it into src/plugins, checks it (admin-next) and rebuilds
            const r = await folder.queueAdd(pluginName, stage, newPluginHash, route.folder === Static.ADMIN_NEXT);
            Object.assign(res, r);
            if (r.ok) {
                logger.info(`${tag} plugin ${pluginName} added to static folder ${route.folder}`);
            } else {
                logger.error(`${tag} plugin ${pluginName} not added to static folder ${route.folder}: ${r.message}`);
            }
            return res;
        } catch (err) {
            logger.error(`${tag} error: ${err}`,err);
            res.ok = false;
            res.message = Static.errorText(err);
            return res;
        }

    }

    /**
     * Remove a plugin from a static folder. For "admin" both the old admin and admin-next are checked (the
     * manifest decides where the copy went). A folder is rebuilt only when it held the plugin.
     * @param {*} staticFolder - the folder the plugin declared
     * @param {*} pluginName
     */
    static async removePluginFromStaticFolder(staticFolder,pluginName) {
        const dists = staticFolder === Static.OLD_ADMIN ? [Static.OLD_ADMIN, Static.ADMIN_NEXT] : [staticFolder];
        await Static.removePluginFromFolders(dists, pluginName);
    }

    /**
     * Remove a plugin's copy from each of these static folders that holds one (through the build queue), and
     * rebuild those folders
     * @param {string[]} dists
     * @param {string} pluginName
     */
    static async removePluginFromFolders(dists, pluginName) {
        const tag = `[Static:removePluginFromStaticFolder]`;
        try {
            if (!dists.length) {
                return;
            }
            if (!StaticOwner.isOwnerProcess()) {
                throw new Error('not the process that owns the static folders');
            }
            if (! await Static.waitForModuleLoaded(tag)) {
                throw new Error('module not loaded!');
            }
            const builds = [];
            for (const dist of dists) {
                const folder = Static.folders[dist];
                if (!folder || !await folder.hasCopy(pluginName)) {
                    continue;
                }
                logger.info(`${tag} removing plugin ${pluginName} from static folder ${dist}`);
                builds.push(folder.queueRemove(pluginName).then((r) => {
                    if (r.ok) {
                        logger.info(`${tag} plugin ${pluginName} removed from static folder ${dist}`);
                    } else {
                        logger.error(`${tag} plugin ${pluginName} removed from static folder ${dist}; rebuild failed`);
                    }
                }));
            }
            await Promise.all(builds);
        } catch (err) {
            logger.error(`${tag} error: ${err}`,err);
        }
    }

    /**
     * Serve static files
     * @param {*} req
     * @param {*} res
     * @returns
     */
    static serve(req, res,next) {
        if (!Static.webServer) {
            logger.error(`[Static] module not loaded!`);
            res.writeHead(500, {
                "Content-Type": "text/plain"
            });
            res.end("500 Internal Server Error\n");
            return;
        }
        Static.webServer.serve(req, res, (err, result) => {
            if (err) {
                logger.error("[Static] Error serving static url " + req.url + " - " + err.message);
                res.writeHead(404, {
                    "Content-Type": "text/plain"
                });
                res.end("404 Not Found\n");
                return;
            }
            //logger.info("[Static] Served GET static file: " + req.url);
        });

    }
}

module.exports = Static;