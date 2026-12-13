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





/**
 * Management of static folders that server admin and desktop web client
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
        this._pending = null; // next build: { plugins: Map<pluginId,{check}>, promise, resolve }
        this._current = null; // running build (same shape)
        this._building = null; // promise of the build loop
    }

    /**
     * Initialize the static folder. Build it if needed
     */
    async init(){
        try {
            logger.info(`${this.tag} init`);
            if (await this.isRebuildNeeded()){
                // through the build queue: a plugin added meanwhile waits for (and coalesces after) this build
                const r = await this.queueBuild();
                if (!r.ok) {
                    throw new Error(r.message);
                }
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
     * Build folder using npm run build (call it through queueBuild, which runs one build at a time) ,copy to dist path and generate hash file
     */
    async buildFolder() {
        const env = Static.buildEnv();
        logger.info(`${this.tag} buildFolder. Building web app...`);
        await this.ensureNodeModules(env);
        let {stdout , stderr} = await commonUtils.execCmd("npm",["run","build"],{  cwd: this.srcPath, env});
        logger.info(`${this.tag} buildFolder. stdout: ${stdout}, stderr: ${stderr}`);
        // copy builded dist to dist folder
        await fs.mkdir(this.distPath,{recursive: true});
        const builtPath = path.join(this.srcPath,"dist");
        await commonUtils.execCmd('cp',["-aT",builtPath,this.distPath]);
        let currentHash = await Static.computeMetaHash(this.srcPath, null, this.exclude);
        let hashPath = path.join(this.distPath,".hash");
        await fs.writeFile(hashPath,currentHash,"utf-8");
        logger.info(`${this.tag} buildFolder. Folder built. hash: ${currentHash}`);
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
            return { folder: Common.adminNext === true ? Static.ADMIN_NEXT : null, admin: true, apiVersion: manifest.apiVersion };
        }
        return { folder: Static.OLD_ADMIN, admin: true, apiVersion: 1 };
    }

    /**
     * First lines of a command's output (or of an error message)
     */
    static errorText(err, lines = Static.ERROR_LINES) {
        let text;
        if (err instanceof commonUtils.ExecCmdError) {
            text = [err.stdout, err.stderr].filter((t) => t && `${t}`.trim()).join("\n");
            if (!text.trim()) {
                text = err.message;
            }
        } else {
            text = (err && err.message) ? err.message : `${err}`;
        }
        return text.split("\n").filter((l) => l.trim() !== "").slice(0, lines).join("\n");
    }

    /**
     * Path of a plugin's copy inside this static folder
     */
    pluginPath(pluginId) {
        return path.join(this.srcPath, "src", "plugins", pluginId);
    }

    /**
     * Run npm ci in admin-next when node_modules is missing
     */
    async ensureNodeModules(env) {
        if (this.src === Static.adminNextFolder.src && !await Static.fileExists(path.join(this.srcPath,"node_modules"))) {
            logger.info(`${this.tag} buildFolder. node_modules missing, running npm ci...`);
            await commonUtils.execCmd("npm",["ci"],{  cwd: this.srcPath, env});
        }
    }

    static buildEnv() {
        let env = process.env;
        if (Common.nodePath) {
            env.PATH = `${Common.nodePath}:${env.PATH}`;
        }
        return env;
    }

    /**
     * Isolated check of one plugin's pages (admin-next): npm run check:plugin -- <pluginId>.
     * Skipped (ok) when the app has no check:plugin script.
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
            await commonUtils.execCmd("npm", ["run", "check:plugin", "--", pluginId], { cwd: this.srcPath, env });
            logger.info(`${this.tag} plugin ${pluginId} passed check:plugin`);
            return { ok: true };
        } catch (err) {
            const message = Static.errorText(err);
            logger.error(`${this.tag} plugin ${pluginId} failed check:plugin; it is removed from the build:\n${message}`);
            return { ok: false, message };
        }
    }

    /**
     * Queue a build of this static folder. One build runs at a time; requests made while a build runs are
     * coalesced into a single next build that sees the latest files ("latest wins").
     * @param {string} [pluginId] - plugin whose copy changed (its result is returned)
     * @param {{check?: boolean}} [opts] - check: run the plugin's isolated check before the build (admin-next)
     * @returns {Promise<{ok: boolean, message?: string}>} never rejects
     */
    queueBuild(pluginId, opts = {}) {
        if (!this._pending) {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            this._pending = { plugins: new Map(), promise, resolve };
        }
        const batch = this._pending;
        if (pluginId) {
            const prev = batch.plugins.get(pluginId) || {};
            batch.plugins.set(pluginId, { check: !!(prev.check || opts.check) });
        }
        if (!this._building) {
            this._building = this._drainBuilds();
        }
        return batch.promise.then((r) => (pluginId && r.plugins.get(pluginId)) || { ok: r.ok, message: r.message });
    }

    /**
     * Promise of the queued or running build that includes this plugin, or null
     */
    buildFor(pluginId) {
        for (const batch of [this._current, this._pending]) {
            if (batch && batch.plugins.has(pluginId)) {
                return batch.promise.then((r) => r.plugins.get(pluginId) || { ok: r.ok, message: r.message });
            }
        }
        return null;
    }

    async _drainBuilds() {
        try {
            while (this._pending) {
                const batch = this._pending;
                this._pending = null;
                this._current = batch;
                const results = new Map();
                for (const [id, o] of batch.plugins) {
                    if (o.check && await Static.fileExists(this.pluginPath(id))) {
                        const r = await this.runPluginCheck(id);
                        if (!r.ok) {
                            await this.removePluginCopy(id);
                            results.set(id, { ok: false, message: r.message });
                        }
                    }
                }
                let ok = true;
                let message;
                try {
                    await this.buildFolder();
                } catch (err) {
                    ok = false;
                    message = Static.errorText(err);
                    logger.error(`${this.tag} build failed:\n${message}`);
                    const blamed = [...batch.plugins.keys()].filter((id) => !results.has(id));
                    await this.onBuildFailed(blamed);
                }
                for (const id of batch.plugins.keys()) {
                    if (!results.has(id)) {
                        results.set(id, ok ? { ok: true } : { ok: false, message });
                    }
                }
                this._current = null;
                batch.resolve({ ok, message, plugins: results });
            }
        } finally {
            this._building = null;
        }
    }

    /**
     * A full build failed with these plugins' copies in it (FLAG 0-2). Their .hash is removed so the next add
     * retries; in admin-next the copies are removed too and the console is rebuilt without them.
     */
    async onBuildFailed(pluginIds) {
        if (!pluginIds.length) {
            return;
        }
        if (this.dist === Static.ADMIN_NEXT) {
            for (const id of pluginIds) {
                await this.removePluginCopy(id);
            }
            logger.info(`${this.tag} rebuilding without plugin(s) ${pluginIds.join(", ")}`);
            this.queueBuild();
        } else {
            for (const id of pluginIds) {
                await fs.rm(path.join(this.pluginPath(id), ".hash"), { force: true });
            }
        }
    }

    async removePluginCopy(pluginId) {
        await fs.rm(this.pluginPath(pluginId), { recursive: true, force: true });
    }

    /**
     * Add or update a plugin to a static folder
     * The static folder will be rebuilt if any file added or changed.
     * An "admin" entry is routed by its nubo-admin-plugin.json (see routeStaticPlugin).
     * @param {*} staticFolder - the folder the plugin declared
     * @param {*} srcPath
     * @param {*} pluginName - the plugin id
     * @param {*} [route] - result of routeStaticPlugin (computed when missing)
     * @returns {Promise<{folder: string|null, admin: boolean, apiVersion: number, ok: boolean, upToDate?: boolean, message?: string}>}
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
                logger.info(`plugin ${pluginName}: apiVersion 2 admin pages not installed: the new admin console is off (Settings adminNext)`);
                res.message = "The new admin console is off (Settings adminNext)";
                return res;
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
                currentPluginHash = await fs.readFile(currentPluginHashPath,"utf-8");
            }
            logger.info(`${tag} currentPluginHash: ${currentPluginHash}`);
            let newPluginHash = await Static.computeMetaHash(srcPath);
            logger.info(`${tag} newPluginHash: ${newPluginHash}`);
            if (currentPluginHash === newPluginHash) {
                logger.info(`${tag} plugin ${pluginName} already up to date`);
                // the copy may still be in a queued/running build (e.g. a quick re-init): report that build
                const inFlight = folder.buildFor(pluginName);
                const r = inFlight ? await inFlight : { ok: true };
                return Object.assign(res, r, { upToDate: true });
            }
            // copy plugin to static folder
            if (await Static.fileExists(pluginPath)) {
                await fs.rm(pluginPath, {recursive: true});
            }
            await fs.mkdir(pluginPath,{recursive: true});
            await commonUtils.execCmd('cp',["-aT",srcPath,pluginPath]);
            await fs.writeFile(currentPluginHashPath,newPluginHash,"utf-8");

            // rebuild static folder (queued; admin-next checks the plugin alone first)
            const r = await folder.queueBuild(pluginName, { check: route.folder === Static.ADMIN_NEXT });
            Object.assign(res, r);
            if (r.ok) {
                logger.info(`${tag} plugin ${pluginName} added to static folder ${route.folder}`);
            } else {
                logger.error(`${tag} plugin ${pluginName} not added to static folder ${route.folder}: build failed`);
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
     * Remove a plugin's copy from each of these static folders that holds one, and rebuild those folders
     * @param {string[]} dists
     * @param {string} pluginName
     */
    static async removePluginFromFolders(dists, pluginName) {
        const tag = `[Static:removePluginFromStaticFolder]`;
        try {
            if (!dists.length) {
                return;
            }
            if (! await Static.waitForModuleLoaded(tag)) {
                throw new Error('module not loaded!');
            }
            const builds = [];
            for (const dist of dists) {
                const folder = Static.folders[dist];
                if (!folder) {
                    continue;
                }
                const pluginPath = folder.pluginPath(pluginName);
                if (!await Static.fileExists(pluginPath)) {
                    continue;
                }
                logger.info(`${tag} removing plugin ${pluginName} from static folder ${dist}, pluginPath: ${pluginPath}`);
                await folder.removePluginCopy(pluginName);
                builds.push(folder.queueBuild().then((r) => {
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