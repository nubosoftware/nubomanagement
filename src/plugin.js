"use strict";

var Common = require('./common.js');
var logger = Common.getLogger(__filename);
const _ = require('underscore');
const fs = require('fs').promises;
var crypto = require('crypto');
const path = require('path');
const express = require('express');
const commonUtils = require('./commonUtils.js');
const originalRequire = require("../scripts/originalRequire");
const eventLog = require('./eventLog.js');
const StaticOwner = require('./staticOwner.js');
const AdminPagesStore = require('./adminPagesStore.js');

// Body parser middleware for plugin routes - ensures JSON body is parsed
// even when plugin routes are registered dynamically after global middleware
const pluginJsonParser = express.json({ limit: 2000000000 });




/**
 * Plugin management class
 * 
 * Plugin Configuration Description TypeScript type:
 * @typedef {Object} PluginConfigurationDescription
 * @property {string} key - The configuration key
 * @property {string} name - Display name for the configuration
 * @property {'string'|'number'|'boolean'|'object'|'array'} dataType - Data type of the configuration value
 * @property {*} defaultValue - Default value for the configuration
 * @property {boolean} [secretValue] - Whether the value is secret (password, private key, etc.). Only allowed for string dataType.
 */
 class Plugin {


    static pluginsLoaded = false;
    static plugins = {};
    /**
     * uploaded plugins whose init message has not run yet in this process: id -> listing stub with adminPages pending
     * and its time (at). Shared with the other workers through AdminPagesStore (plugin_pendingUploads); a stub older
     * than AdminPagesStore.PENDING_TTL_MS is dropped.
     */
    static pendingUploads = new Map();
    /** a plain (unscoped) npm package name: the plugin id is a folder name in the static folders */
    static PLAIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;
    static pluginsFolder;
    static coreModule;
    static publicServers = []; // list of public servers that are available to the plugins
    static triggers = {}; // triggers that are available to the plugins

    initialized = false;
    id;
    version;
    name;
    description;
    active = false;
    configuration = {};
    confDescriptions = [];
    dbItem;
    status;
    error = "";
    staticPlugIns = [];
    /**
     * Status of the plugin's pages for the new admin console (GET api/plugins, api/plugins/<id>).
     *
     * Where it lives: computed by the process that owns the static folders (staticOwner.js) and recorded in Redis
     * (adminPagesStore.js, key plugin_adminPages_<id>), so every REST worker reports the same value; pending is
     * recorded by whichever worker takes the activate / upload request. GET reads the shared record first and falls
     * back to this process's own value (effectiveAdminPages). The owner rewrites every plugin's record at its startup.
     *
     * States:
     * - pending: transient. Set (and recorded, awaited) by the activate (POST api/plugins/<id> {active:true}) and
     *   upload (PUT api/plugins) handlers before they send the async "init"; a newly uploaded plugin is listed as a
     *   stub with this status until the process has run its init. Becomes one of the states below when the owner's
     *   init runs. Expires: a pending older than 10 min (init message lost) reads as none.
     * - building: transient. The plugin's v2 copy is queued, being checked, or waiting for (or in) an admin
     *   build — also when its copy is already up to date but a build of the folder is queued or running.
     * - ok: final. The plugin's current v2 copy is in the admin build that is being served.
     * - buildFailed: final. message = the reason (last 20 relevant lines): the plugin's check:plugin output, its own
     *   build error (found by rebuilding without it), "... timed out after N min", or — when the admin fails to
     *   build with no plugin to blame (core error) — that build's error, for every plugin whose copy is in it.
     * - needsMigration: final. The plugin's only admin pages are old ones (Vue 2: no nubo-admin-plugin.json with
     *   apiVersion >= 2). They are refused (SysAid 13821 M6): nothing is copied, a previous copy is removed, and
     *   the log says "plugin <id>: admin pages use the old (Vue 2) admin API; migrate them (apiVersion 2)". A plugin
     *   that also lists a v2 admin entry gets its status from that entry (the v1 entry is ignored, info log only).
     * - none: final. No admin entry; the plugin is inactive (not known while inactive: inactive plugins are not
     *   routed), or failed to initialize.
     *
     * Init failure at boot: a plugin whose init throws at boot has no static entries, so the startup set-up
     * (initStaticPluginsAfterRestServerStart) treats its admin copy as stale: it is removed (the admin is rebuilt)
     * and its pages are gone until its next successful init copies them back. A failed re-init at runtime does not
     * touch the copies and keeps the last status.
     *
     * Transitions: (any) --activate/upload--> pending --init--> building | needsMigration | none;
     * building --queue done--> ok | buildFailed; (any) --deactivate/delete (init of an inactive plugin)--> none.
     * A re-init of an active plugin (configuration save, re-upload) keeps the last status until init sets
     * building. Clients poll while status is pending or building.
     * @type {{status: 'none'|'pending'|'building'|'ok'|'needsMigration'|'buildFailed', message?: string}}
     */
    adminPages = { status: 'none' };
    adminPagesAt = 0; // when adminPages was set (a pending older than AdminPagesStore.PENDING_TTL_MS reads as none)
    adminPagesDone = null; // promise that settles when the admin pages status is final
    pluginInitResponse;
    publicRoutes = [];
    sessionType = undefined;


    static PLUGIN_STATUS_NOT_ACTIVE = 0;
    static PLUGIN_STATUS_ERROR = 1;
    static PLUGIN_STATUS_LOADED = 2;


    /**
     * Constructor
     * @param {*} dbItem
     */
    constructor(dbItem) {
        this.id = dbItem.id;
        this.version = dbItem.version;
        this.name = dbItem.name;
        this.description = dbItem.description;
        this.active = dbItem.active == 1 ? true : false;
        if (dbItem.configuration) {
            try {
                this.configuration = JSON.parse(dbItem.configuration);
            } catch (err) {
                logger.error(`Error parsing configuration for plugin ${this.id}. err: ${err}`,err);
            }
        }
        if (!this.configuration) {
            this.configuration = {};
        }
        this.dbItem = dbItem;
        this.status = Plugin.PLUGIN_STATUS_NOT_ACTIVE;
        this.initialized = false;
    }


    static async fileExists(filepath) {
        try {
            await fs.access(filepath);
            return true;
        } catch (e) {
            return false;
        }
    }

    async updatePluginFolderIfNeeded() {
        try {
            if (!this.pluginFolderPath) {
                throw new Error("this.pluginFolderPath is missing");
            }
            let packageHashFile = path.join(this.pluginFolderPath,"packagehash");
            if (await Plugin.fileExists(packageHashFile)) {
                let existingHash = await fs.readFile(packageHashFile,"utf-8");
                if (existingHash.trim() == this.dbItem.packagehash) {
                    logger.info(`packagehash in folder (${existingHash}) is the same as databse hash (${this.dbItem.packagehash})`);
                    return;
                } else {
                    logger.info(`packagehash in folder (${existingHash}) is not the same as databse hash (${this.dbItem.packagehash})`);
                }
            }
            logger.info(`Updating plugin folder`);
            // check if path exist and delete it
            if (await Plugin.fileExists(this.pluginFolderPath)) {
                // delete existing path
                await fs.rm(this.pluginFolderPath,{recursive: true});
            }
            // create plugin folder
            await fs.mkdir(this.pluginFolderPath, { recursive: true });

            //read package buffer from db
            let itemWithPackage = await Common.db.Plugins.findOne({
                //attributes: ['id','packagehash','package'],
                where: {
                    id: this.dbItem.id
                },
            });

            //copy package file to foler
            let packagePath = path.join(this.pluginFolderPath,"package.tgz");
            await fs.writeFile(packagePath,itemWithPackage.package);

            // extract the package into the folder
            let mainPackage = await Plugin.buildPluginFolder(this.pluginFolderPath,packagePath,this,this.dbItem.id);

            // write the packagehash
            await fs.writeFile(packageHashFile,itemWithPackage.packagehash,"utf-8");

            return mainPackage;

        } catch (err) {
            logger.error(`updatePluginFolderIfNeeded Error. id: ${this.id}, err: ${err}`,err);
        }
    }

    /**
     *
     * @returns Initialize the plugin. If plugin is active load it into memory
     */
    async init() {
        try {
            if (!this.id || !this.dbItem) {
                throw new Error(`init. Invalid plugin item`);
            }

            Plugin.plugins[this.id] = this;

            logger.info(`Init plugin: ${this.id}.`);
            this.pluginFolderName = `plugin_${this.id}`;
            this.pluginFolderPath = path.join(Plugin.pluginsFolder,this.pluginFolderName);

            await this.updatePluginFolderIfNeeded();

            let packageJsonMain = await fs.readFile(path.join(this.pluginFolderPath,"package.json"),"utf-8");
            // logger.info(`Main package.json: ${packageJsonMain}`);
            this.mainPackage = JSON.parse(packageJsonMain);

            this.moduleJS = path.join(this.pluginFolderPath,this.mainPackage.main);
            let module =  originalRequire.require(this.moduleJS);
            this.pluginModule = module.getPluginModule();
            // this.vm = vm;
            // this.vm.sandbox.pluginModule = this.pluginModule;
            if (!this.pluginModule) {
                throw new Error("Plugin module not found in package");
            }
            if (typeof this.pluginModule.init !== 'function') {
                throw new Error("Init not found in plugin module");
            }

            if (this.pluginModule.getConfDesciptions) {
                this.confDescriptions = this.pluginModule.getConfDesciptions();
                // Decrypt secret values in configuration now that we have the descriptions
                const hasSecrets = this.confDescriptions.some(desc => desc.secretValue === true);
                if (hasSecrets) {
                    logger.info(`Plugin ${this.id}: Decrypting secret configuration values`);
                }
                this.configuration = this.decryptSecretValues(this.configuration, this.confDescriptions);
            }

            if (!this.active) {
                return;
            }

            // calling plugin init
            logger.info(`Calling plugin init..`);
            let core = Object.assign({
                pluginId : this.id,
                pluginName : this.name,
                pluginVersion : this.version,
                plugin: {
                    sendMessageToPlugin: async (pluginId, message) => {
                        await Plugin.sendMessageToPlugin(pluginId, message);
                    },
                    defineDBModel: (modelName, modelDefinition, options) => {
                        options = options || {};
                        options.tableName = `p_${this.id}_${modelName}`.replaceAll("-","_").toLowerCase();
                        logger.info(`defineDBModel. modelName: ${modelName}`);
                        return Common.sequelize.define(modelName, modelDefinition, options);
                    },
                    createEvent: (isSecurityEvent, email, mainDomain, extraInfo, level) => {    
                        const eventType = isSecurityEvent ? eventLog.EV_CONST.EV_PLUGIN_SECURITY_EVENT : eventLog.EV_CONST.EV_PLUGIN_EVENT;
                        if (!level) {
                            level = eventLog.EV_CONST.INFO;
                        }
                        return eventLog.createEvent(eventType && eventType > 0 ? eventType : eventLog.EV_CONST.EV_PLUGIN_EVENT, email, mainDomain, extraInfo, level);
                    },
                    sendSmsMessage: async (phoneNumber, message) => {
                        return new Promise((resolve, reject) => {
                            smsNotification.sendSmsNotificationInternal(phoneNumber, message, null, function (message, status) {
                                logger.info(message);
                                if (status == 0) {
                                    reject(message);
                                } else {
                                    resolve(message);
                                }
                            });
                        });
                    },
                    sendEmailMessage: async (mailOptions) => {                      
                        return new Promise((resolve, reject) => {
                            Common.mailer.send(mailOptions, function (success, message) {
                                if (!success) {
                                    logger.info("email send error: " + message);
                                    reject(message);
                                } else {
                                    resolve(message);
                                }
                            });
                        });
                    }
                }
            }, Plugin.getCoreModule());
            this.pluginInitResponse =  this.pluginModule.init(core,this.configuration);
            logger.info(`Plugin initialized!`);
            // always: a version without (admin) static folders must still remove the copies of an older version
            this.staticPlugIns = (this.pluginInitResponse && this.pluginInitResponse.staticFoldersPlugins) || [];
            await this.initStaticPlugins();
            if (this.pluginInitResponse) {
                this.addPublicServerHandlers();
                this.addTriggers();
                if (this.pluginInitResponse.sessionType) {
                    this.sessionType = this.pluginInitResponse.sessionType;
                    // mark reload of session types
                    require('./SessionController').reloadSessionTypesCache();
                }
            }

            this.status = Plugin.PLUGIN_STATUS_LOADED;
            this.initialized = true;
        } catch (err) {
            this.status = Plugin.PLUGIN_STATUS_ERROR;
            this.error = `Error initializing plugin: ${err}`;
            logger.error(`Error initializing plugin. id: ${this.id}, err: ${err}`,err);
        } finally {
            // inactive, failed before its static folders, or not the rest server: pending is never left behind
            if (this.adminPages && this.adminPages.status === 'pending') {
                this.adminPages = { status: 'none' };
            }
            if (!this.staticPluginsInitialized && StaticOwner.isOwner()) {
                // the owner settles the shared record too (another worker may have recorded pending)
                await this.setAdminPages(this.adminPages, true);
            }
        }
    }

    /**
     * Set the admin pages status in this process and, with share, record it for every worker (AdminPagesStore):
     * the static folders owner shares every status it computes; a REST handler shares the pending it sets.
     * Never rejects.
     * @param {{status: string, message?: string}} value
     * @param {boolean} [share]
     */
    setAdminPages(value, share = false) {
        this.adminPages = value;
        this.adminPagesAt = Date.now();
        if (share) {
            return AdminPagesStore.set(this.id, value);
        }
        return Promise.resolve();
    }

    /**
     * The admin pages status GET reports: the shared record when there is one, else this process's own value (a
     * pending older than PENDING_TTL_MS reads as none)
     * @param {object|null} shared - AdminPagesStore record
     */
    effectiveAdminPages(shared) {
        if (shared) {
            return shared;
        }
        const local = this.adminPages || { status: 'none' };
        if (local.status === 'pending' && this.adminPagesAt && Date.now() - this.adminPagesAt > AdminPagesStore.PENDING_TTL_MS) {
            return { status: 'none' };
        }
        return local;
    }

    async deinit(removeStaticPlugins) {
        try {
            this.status = Plugin.PLUGIN_STATUS_NOT_ACTIVE;
            this.initialized = false;
            if (this.pluginModule) {
                if (this.pluginModule.deinit) {
                    const result = this.pluginModule.deinit();
                    if (result instanceof Promise) {
                        // wait for the deinit to finish
                        await result;
                    }
                }
                this.pluginModule = undefined;

            }
            if (this.moduleJS) {
                originalRequire.unrequire(this.moduleJS);
                this.moduleJS = undefined;
            }
            if (removeStaticPlugins) {
                await this.removeStaticPlugins();
            }
            this.removePublicServerHandlers();
            this.removeTriggers();



        } catch (err) {
            this.status = Plugin.PLUGIN_STATUS_ERROR;
            this.error = `Error deinitializing plugin: ${err}`;
            logger.error(`Error deinitializing plugin. id: ${this.id}, err: ${err}`,err);
        }

    }

    /**
     * Initialize static folders plugins available in the plugin.
     * Routes each entry (admin entries by their nubo-admin-plugin.json), sets adminPages right away
     * (building / needsMigration / none) and records the final status when the copies and builds finish
     * (adminPagesDone). Builds are not awaited here: they can take minutes.
     */
    async initStaticPlugins() {
        try {
            if (Common.isDaemonProcess) {
                // logger.info(`initStaticPlugins. Not initializing static plugins in daemon process`);
                return;
            }
            if (!Common.isRestServer) {
                // logger.info(`initStaticPlugins. Not initializing static plugins in non restserver process`);
                return;
            }
            if (!StaticOwner.isOwner()) {
                // another REST worker owns the static folders: it gets the same init message and does the work
                return;
            }
            this.staticPluginsInitialized = true;
            const Static = require('./staticFolders');
            const entries = [];
            const targets = new Set();
            for (const staticPlugIn of this.staticPlugIns) {
                const srcPath = path.join(path.dirname(this.moduleJS),staticPlugIn.path);
                const route = await Static.routeStaticPlugin(staticPlugIn.staticFolder, srcPath, this.id);
                if (route.folder) {
                    // one copy per folder (src/plugins/<id>): two entries routed to one folder would race on it
                    if (targets.has(route.folder)) {
                        logger.warn(`plugin ${this.id}: static entry ${staticPlugIn.path} ignored: an earlier entry already goes to static folder ${route.folder} (the first one is used)`);
                        continue;
                    }
                    targets.add(route.folder);
                }
                entries.push({ staticFolder: staticPlugIn.staticFolder, srcPath, route });
            }
            const v2 = entries.find((e) => e.route.admin && e.route.apiVersion >= 2);
            const v1 = entries.filter((e) => e.route.admin && e.route.apiVersion < 2);
            for (const e of v1) {
                if (v2) {
                    logger.info(`plugin ${this.id}: old (Vue 2) admin entry ${path.basename(e.srcPath)} ignored; its apiVersion 2 admin entry is used`);
                } else {
                    logger.warn(Static.v1LogText(this.id));
                }
            }
            if (v2) {
                await this.setAdminPages({ status: 'building' }, true);
            } else {
                await this.setAdminPages({ status: v1.length ? 'needsMigration' : 'none' }, true);
            }
            // a copy left in the admin when this plugin no longer routes to it (v1 pages only: refused; a version
            // without admin entries or without staticFoldersPlugins): removed (cheap when there is none)
            const stale = entries.some((e) => e.route.admin && e.route.folder === Static.ADMIN) ? [] : [Static.ADMIN];
            // refused (v1) entries are not handed to the folders
            const routed = entries.filter((e) => e.route.folder);
            const adds = routed.map((e) => Static.addPluginToStaticFolder(e.staticFolder, e.srcPath, this.id, e.route));
            this.adminPagesDone = Promise.all([Promise.all(adds), Static.removePluginFromFolders(stale, this.id)])
                .then(([results]) => {
                    const v2Index = v2 ? routed.indexOf(v2) : -1;
                    if (v2Index >= 0) {
                        const r = results[v2Index];
                        logger.info(`plugin ${this.id}: admin pages status: ${r.ok ? 'ok' : 'buildFailed'}`);
                        return this.setAdminPages(r.ok ? { status: 'ok' } : { status: 'buildFailed', message: r.message || 'Build failed' }, true);
                    }
                })
                .catch((err) => {
                    logger.error(`initStaticPlugins Error. id: ${this.id}, err: ${err}`,err);
                });
        } catch (err) {
            logger.error(`initStaticPlugins Error. id: ${this.id}, err: ${err}`,err);
        }
    }

    /**
     * Rest server only: set up the static (admin) folders of the plugins that were initialised before
     * Common.isRestServer was set. At boot, plugins load (and call initStaticPlugins) before restserver's main function
     * marks the process, so without this their admin pages were only set up after a later activate (SysAid 13821 M5).
     * A plugin still initialising calls initStaticPlugins itself once it gets there.
     * Only the static folders owner does anything (initStaticPlugins); it records every plugin's status, which
     * replaces whatever a previous run left in the shared store. Inactive plugins and plugins whose init failed get
     * an empty entry list: their copies are removed (see adminPages: init failure at boot).
     */
    static async initStaticPluginsAfterRestServerStart() {
        for (const plugin of Object.values(Plugin.plugins)) {
            if (Array.isArray(plugin.staticPlugIns) && !plugin.staticPluginsInitialized) {
                await plugin.initStaticPlugins();
            }
        }
    }

    /**
     * Remove static folders plugins available in the plugin
     * @returns
     */
    async removeStaticPlugins() {
        try {
            if (Common.isDaemonProcess) {
                return;
            }
            const owner = StaticOwner.isOwner();
            if (owner) {
                // other workers leave the folders to the owner (it gets the same init / delete message)
                const Static = require('./staticFolders');
                // a plugin may declare "admin" twice (v1 + v2 entries): one copy, removed once
                const folders = new Set(this.staticPlugIns.map((staticPlugIn) => staticPlugIn.staticFolder));
                for (const staticFolder of folders) {
                    Static.removePluginFromStaticFolder(staticFolder,this.id); // do not wait for this
                }
            }
            this.staticPlugIns = [];
            await this.setAdminPages({ status: 'none' }, owner);

        } catch (err) {
            logger.error(`removeStaticPlugins Error. id: ${this.id}, err: ${err}`,err);
        }
    }


    /**
     * Add public server handlers
     * @param {Object} [newEntry] - optional { server, pluginRouter } to add to a single server
     */
    addPublicServerHandlers(newEntry) {
        // add handlers to public servers
        if (this.pluginInitResponse && this.pluginInitResponse.publicServerHandlers) {
            for (const publicServerHandler of this.pluginInitResponse.publicServerHandlers) {
                try {

                    const handler = publicServerHandler.handler;
                    const isMissingNextArg = handler.length < 3;
                    const isNotAsync = handler.constructor.name !== 'AsyncFunction';
                     if (isMissingNextArg && isNotAsync) {
                        // create a wrapper function that adds the next argument
                        publicServerHandler.handler = (req,res,next) => {
                            handler(req,res);
                        };
                    }
                    const targets = newEntry ? [newEntry] : Plugin.publicServers;
                    for (const entry of targets) {
                        const router = entry.pluginRouter;
                        router[publicServerHandler.method](publicServerHandler.path, pluginJsonParser, publicServerHandler.handler);
                        const layer = router.stack[router.stack.length - 1];
                        this.publicRoutes.push({ layer, router });
                    }
                } catch (err) {
                    logger.info(`[Plugin:${this.id}] Error adding public server handler. plugin: ${this.id}, err: ${err}`);
                }
            }
        }
        // call triqger handlers
    }

    /**
     * Remove public server handlers
     */
    removePublicServerHandlers() {
        // remove handlers from the plugin router. Splicing from the router's
        // own stack preserves the router's position in the parent app stack,
        // so plugin routes can be re-added later without falling behind
        // catch-all routes registered after the router was mounted.
        for (const publicRoute of this.publicRoutes) {
            const idx = publicRoute.router.stack.indexOf(publicRoute.layer);
            if (idx !== -1) {
                publicRoute.router.stack.splice(idx, 1);
            }
        }
        this.publicRoutes = [];
    }

    /**
     * Add triggers to static triggers list
     */
    addTriggers() {
        if (this.pluginInitResponse && this.pluginInitResponse.triggers) {
            for (const trigger of this.pluginInitResponse.triggers) {
                const triggerKey = `${trigger.objectType}_${trigger.action}`;
                Plugin.triggers[triggerKey] = Plugin.triggers[triggerKey] || [];
                Plugin.triggers[triggerKey].push({pluginId: this.id, trigger: trigger});
                // logger.info(`Added trigger. plugin: ${this.id}, trigger: ${triggerKey}`);
            }
        }
    }

    /**
     * Remove triggers from static triggers list
     */
    removeTriggers() {
        if (this.pluginInitResponse && this.pluginInitResponse.triggers) {
            for (const trigger of this.pluginInitResponse.triggers) {
                const triggerKey = `${trigger.objectType}_${trigger.action}`;
                if (Plugin.triggers[triggerKey]) {
                    const index = Plugin.triggers[triggerKey].findIndex((item) => item.pluginId === this.id);
                    if (index >= 0) {
                        Plugin.triggers[triggerKey].splice(index,1);
                        // logger.info(`Removed trigger. plugin: ${this.id}, trigger: ${triggerKey}`);
                    }
                }
            }
        }
    }

    /**
     * Invoke async trigger in all plugins and wait for result
     * Only one plugin can return a non null result and the result will be returned
     * @param {*} objectType
     * @param {*} action
     * @param  {...any} params
     * @returns {Promise} - return the first non null result or null
     */
    static async invokeTriggerWaitForResult(objectType, action, ...params) {
        try {
            // logger.info(`invokeTriggerWaitForResult. objectType: ${objectType}, action: ${action}, params: ${params.length}`);
            const triggerKey = `${objectType}_${action}`;
            if (Plugin.triggers[triggerKey]) {
                for (const trigger of Plugin.triggers[triggerKey]) {
                    const plugin = Plugin.plugins[trigger.pluginId];
                    if (plugin) {
                        try {
                            const result = await trigger.trigger.handler(objectType,action,...params);
                            if (result !== null) {
                                return result;
                            }
                        } catch (err) {
                            logger.error(`Error invoking trigger. plugin: ${plugin.id}, trigger: ${triggerKey}, err: ${err}`,err);
                        }
                    }
                }
            } else {
                logger.info(`No trigger found. objectType: ${objectType}, action: ${action}`);
            }
        } catch (err) {
            logger.error(`Error invoking trigger. objectType: ${objectType}, action: ${action}, err: ${err}`,err);
        }
        return null;
    }

    /**
     * Invoke trigger in all plugins
     * @param {*} objectType
     * @param {*} action
     * @param  {...any} params
     */
    static invokeTrigger(objectType, action, ...params) {
        try {
            const triggerKey = `${objectType}_${action}`;
            if (Plugin.triggers[triggerKey]) {
                for (const trigger of Plugin.triggers[triggerKey]) {
                    const plugin = Plugin.plugins[trigger.pluginId];
                    if (plugin) {
                        try {
                            let result = trigger.trigger.handler(objectType,action,...params);
                            if (result !== null && result instanceof Promise) {
                                // special case - if the result is a promise, wait for it and print the result
                                result.then((result) => {
                                }).catch((err) => {
                                    logger.error(`Error invoking trigger. plugin: ${plugin.id}, trigger: ${triggerKey}, err: ${err}`,err);
                                });
                            }
                        } catch (err) {
                            logger.error(`Error invoking trigger. plugin: ${plugin.id}, trigger: ${triggerKey}, err: ${err}`,err);
                        }
                    }
                }
            }
        } catch (err) {
            logger.error(`Error invoking trigger. objectType: ${objectType}, action: ${action}, err: ${err}`,err);
        }
    }




    /**
     *
     * @returns
     */
    static getCoreModule() {
        if (!Plugin.coreModule) {
            Plugin.coreModule =
            {
                Common,
                Login: require('./login.js'),
                Otp: require('./otp.js'),
                CommonUtils: require("./commonUtils.js"),
                UserUtils: require("./userUtils.js"),
                User: require("./user.js"),
                Session: require('./session').Session,
                SessionController: require('./SessionController'),
                Settings: require('./settings'),
                nubocronAPI: require('./nubocronAPI'),
                nuboCronJobs: require('./nuboCronJobs'),
                AddProfilesToGroup: require('./ControlPanel/addProfilesToGroup'),
                RemoveProfilesFromGroup: require('./ControlPanel/removeProfilesFromGroup.js'),
                DeleteGroups: require('./ControlPanel/deleteGroups.js'),
                Notifications: require('./Notifications.js'),
                updateSecurityPolicy: require('./ControlPanel/updateSecurityPolicy.js'),
                DaemonTools: require('./daemonTools.js'),
                FrontEndService: require('./frontEndService'),
                StartSession: require('./StartSession'),
                Service: require("./service.js"),
                Apps: require('./pluginApps.js'),
                redis: {
                    sendCommand: async (command, ...params) => {
                        if (!Common.redisClient[command]) {
                            throw new Error(`Redis command not found: ${command}`);
                        } else {
                            // console.log(`sendCommand: ${command}`);sssss
                        }
                        return await Common.redisClient[command](...params);
                    }
                },
            };
        }
        return Plugin.coreModule;
    }

    /**
     * Load all plugins from database and initialize all active plugins
     */
    static async loadFromDB() {
        if (!Common.pluginsEnabled) {
            throw new Error("Plugins are disabled!");
        }
        if (Plugin.pluginsLoaded) {
            logger.info(`Plugins already loaded`);
            return
        }
        try {
            logger.info(`Load plugins`);
            Plugin.pluginsFolder = path.resolve(Common.rootDir,"plugins");
            await fs.mkdir(Plugin.pluginsFolder, { recursive: true });
            let results = await Common.db.Plugins.findAll({
                attributes: ['id','version','name','description','active','packagehash','configuration'],
            }); // get alll records
            logger.info(`loadFromDB. results: ${results.length}`);
            for (const dbItem of results) {
                let plugin = new Plugin(dbItem);
                // initialize plugin
                await plugin.init();
            }
            Plugin.pluginsLoaded = true;
            Common.redisSub.subscribe("plugin", (message) => {
                // logger.info(`Message from redis plugin channel: ${message}`);
                Plugin.handleMessage(message);
            });

        } catch (err) {
            logger.error(`Error loading plugins from db: ${err}`,err);
        }
    }

    /**
     * Handle message from plugin channel
     * @param {*} message
     */
    static async handleMessage(message) {
        try {
            // logger.info(`handleMessage. message: ${message}`);
            const msg = JSON.parse(message);
            if (msg.pluginId) {
                const oldPlugin = Plugin.plugins[msg.pluginId];
                if (msg.command == "init") {
                    // load the plugin from db
                    let dbItem;
                    try {
                        dbItem = await Common.db.Plugins.findOne({
                            attributes: ['id','version','name','description','active','packagehash','configuration'],
                            where: {
                                id: msg.pluginId
                            },
                        });
                    } finally {
                        // this process knows the plugin from here on (or never will): its upload stub goes
                        Plugin.pendingUploads.delete(msg.pluginId);
                    }
                    if (!dbItem) {
                        logger.error(`handleMessage. Plugin not found: ${msg.pluginId}`);
                        if (!oldPlugin) {
                            // an upload that left no DB row: no worker lists it
                            await AdminPagesStore.remove(msg.pluginId);
                        }
                        return;
                    }
                    if (oldPlugin) {
                        logger.info(`handleMessage. Reinitialize plugin: ${msg.pluginId}`);
                        if (oldPlugin.initialized) {
                            await oldPlugin.deinit(dbItem.active == 0);
                        }
                    } else {
                        logger.info(`handleMessage. New plugin: ${msg.pluginId}`);
                    }
                    let plugin = new Plugin(dbItem);
                    if (oldPlugin && dbItem.active == 1) {
                        // keep showing the last admin pages status until init recomputes it
                        plugin.adminPages = oldPlugin.adminPages;
                        plugin.adminPagesAt = oldPlugin.adminPagesAt;
                    }
                    // initialize plugin
                    await plugin.init();
                } else if (msg.command == "delete") {
                    if (oldPlugin) {
                        logger.info(`handleMessage. Delete plugin: ${msg.pluginId}`);
                        if (oldPlugin.initialized) {
                            await oldPlugin.deinit(true);
                        }
                        delete Plugin.plugins[msg.pluginId];
                    }
                    if (StaticOwner.isOwner()) {
                        // after the owner's own "none": nothing is left in the shared store
                        await AdminPagesStore.remove(msg.pluginId);
                    }
                } else if (msg.command == "pluginMessage") {
                    if (oldPlugin) {
                        // logger.info(`handleMessage. Message to plugin: ${msg.pluginId}`);
                       const fnName = "handleMessage";
                        if (oldPlugin.status == Plugin.PLUGIN_STATUS_LOADED && oldPlugin.pluginModule ) {
                            if (fnName in oldPlugin.pluginModule && typeof oldPlugin.pluginModule[fnName] === "function") {
                                oldPlugin.pluginModule[fnName](msg.message);
                            }
                        }
                    }
                } else {
                    logger.error(`handleMessage. Command not found: ${message}`);
                }
            } else {
                logger.error(`Invalid message: ${message}`);
            }
        } catch (err) {
            logger.error(`Error handling message: ${err}`,err);
        }
    }

    /**
     * Send message to all processes that handle plugins: published on the Redis "plugin" channel, which every
     * process subscribes to (loadFromDB), the sender and the static folders owner included
     * @param {*} msg
     */
    static sendMessage(msg) {
        try {
            // logger.info(`sendMessage. message: ${JSON.stringify(msg,null,2)}`);
            Common.redisClient.publish("plugin", JSON.stringify(msg));
        } catch (err) {
            logger.error(`Error sending message: ${err}`,err);
        }
    }

    static async sendMessageToPlugin(pluginId, message) {
        Plugin.sendMessage({command: "pluginMessage", pluginId: pluginId, message: message});
    }

    /**
     * Return number of loaded plugins
     * @returns
     */
    static getLoadedPluginsCount() {
        if (!Plugin.pluginsLoaded) {
           return 0;
        }
        let cnt = Object.keys(Plugin.plugins).length;
        return cnt;
    }

    /**
     * Get plugin by id
     * @param {*} id
     * @returns plugin or null
     */
    static getPluginById(id) {
        return Plugin.plugins[id];
    }

    /**
     * Return all plugin details
     * @param {*} req
     * @param {*} res
     */
    static async getAll(req,res) {
        if (!Plugin.pluginsLoaded) {
            await Plugin.loadFromDB()
        }
        try {
            let results = [];
            const stubs = await Plugin.listPendingUploads();
            const shared = await AdminPagesStore.getMany([...Object.keys(Plugin.plugins), ...stubs.keys()]);
            for (const id in Plugin.plugins) {
                const plugin = Plugin.plugins[id];
                const item = _.pick(plugin,"id","version","name","description","active","status","error");
                item.adminPages = plugin.effectiveAdminPages(shared.get(id));
                results.push(item);
            }
            for (const [id, stub] of stubs) {
                results.push(Object.assign(_.omit(stub, "at"), { adminPages: shared.get(id) || stub.adminPages }));
            }
            // logger.info(`getAll. results: ${JSON.stringify(results,null,2)}`);
            res.send({
                status: Common.STATUS_OK,
                message: "Request was fulfilled",
                results
            });
        } catch (err) {
            logger.error(`Error: ${err}`,err);
            res.send({
                status: Common.STATUS_ERROR,
                message: "Internal error"
            });
        }
    }

    /**
     * Upload stubs (this process's and the shared ones, younger than PENDING_TTL_MS) of plugins this process does
     * not know yet
     * @returns {Promise<Map<string, object>>} id -> stub (with "at")
     */
    static async listPendingUploads() {
        const out = new Map();
        const now = Date.now();
        for (const [id, stub] of Plugin.pendingUploads) {
            if (!(now - stub.at <= AdminPagesStore.PENDING_TTL_MS)) {
                Plugin.pendingUploads.delete(id);
            } else if (!Plugin.plugins[id]) {
                out.set(id, stub);
            }
        }
        for (const stub of await AdminPagesStore.pendingUploads()) {
            if (!Plugin.plugins[stub.id] && !out.has(stub.id)) {
                out.set(stub.id, stub);
            }
        }
        return out;
    }

    /**
     * get plugin details
     * @param {*} id
     * @param {*} req
     * @param {*} res
     */
    static async getPlugin(id,req,res) {
        if (!Plugin.pluginsLoaded) {
            await Plugin.loadFromDB()
        }
        try {
            const plugin = Plugin.plugins[id];
            if (!plugin) {
                const stub = (await Plugin.listPendingUploads()).get(id);
                if (stub) {
                    // just uploaded, its init has not run here yet
                    const shared = await AdminPagesStore.get(id);
                    res.send({
                        status: Common.STATUS_OK,
                        message: "Request was fulfilled",
                        plugin: Object.assign({ configuration: {}, confDescriptions: [] }, _.omit(stub, "at"),
                            { adminPages: shared || stub.adminPages })
                    });
                    return;
                }
            }
            if (!plugin) {
                throw new Error(`Plugin not found: ${id}`);
            }
            let pluginRes = _.pick(plugin,"id","version","name","description","active","status","error","configuration","confDescriptions")
            pluginRes.adminPages = plugin.effectiveAdminPages(await AdminPagesStore.get(id));
            
            // Filter secret values in configuration for API response
            if (pluginRes.configuration && pluginRes.confDescriptions) {
                pluginRes.configuration = plugin.filterSecretValuesForResponse(pluginRes.configuration, pluginRes.confDescriptions);
            }
            
            // logger.info(`getPlugin. configuration: s${JSON.stringify(pluginRes.configuration,null,2)}`);
            res.send({
                status: Common.STATUS_OK,
                message: "Request was fulfilled",
                plugin: pluginRes
            });
        } catch (err) {
            logger.error(`Error: ${err}`,err);
            res.send({
                status: Common.STATUS_ERROR,
                message: "Internal error"
            });
        }
    }



    /**
     * Remove plugin
     * @param {*} id
     * @param {*} req
     * @param {*} res
     */
    static async delete(id,req,res) {
        if (!Plugin.pluginsLoaded) {
            await Plugin.loadFromDB()
        }
        logger.info(`Delete plugin: ${id}`);
        try {
            const plugin = Plugin.plugins[id];
            if (!plugin) {
                throw new Error(`Plugin not found: ${id}`);
            }
            await plugin.deinit(true);
            if (plugin.pluginFolderPath) {
                try {
                    logger.info(`Delete plugin folder: ${plugin.pluginFolderPath}`);
                    await fs.rm(plugin.pluginFolderPath,{recursive: true});
                } catch (err) {
                    logger.error(`Error deleting plugin folder: ${err}`);
                }
            }
            await Common.db.Plugins.destroy({
                where : {
                    id : id,
                }
            });
            await AdminPagesStore.remove(id);
            Plugin.sendMessage({command: "delete", pluginId: id});
            // delete Plugin.plugins[id];
            logger.info(`Plugin deleted: ${id}`);

            eventLog.logAdminEvent(req && req.nubodata && req.nubodata.adminLogin,
                eventLog.EV_CONST.EV_PLUGIN_UNINSTALL, null, null,
                `Uninstalled plugin ${plugin.name || id} (id: ${id})`, eventLog.EV_CONST.WARN);

            res.send({
                status: Common.STATUS_OK,
                message: "Request was fulfilled",
            });
        } catch (err) {
            logger.error(`Error delete plugin: ${err}`,err);
            res.send({
                status: Common.STATUS_ERROR,
                message: "Internal error"
            });
        }

    }

    /**
     * Update plugin - enable/disable or change configuration
     * @param {*} id
     * @param {*} req
     * @param {*} res
     */
    static async update(id,req,res) {
        if (!Plugin.pluginsLoaded) {
            await Plugin.loadFromDB()
        }
        logger.info(`Update plugin: ${id}`);
        try {
            const plugin = Plugin.plugins[id];
            if (!plugin) {
                throw new Error(`Plugin not found: ${id}`);
            }
            // active is optional: a body with only configuration saves the configuration (C14)
            if (req.params.active === undefined && req.params.configuration === undefined) {
                throw new Error(`Update. Invalid parameter`);
            }
            if (req.params.configuration) {
                // Handle plugin configuration update with secret value support
                // - "***SECRET_VALUE_SET***" means preserve existing secret value
                // - Empty string means set secret value to empty
                // - Any other value means update secret value to new value
                let newConf = req.params.configuration;
                let oldConf = plugin.configuration;
                
                // Get existing encrypted configuration from database for secret value preservation
                let existingEncryptedConf = null;
                if (plugin.dbItem.configuration) {
                    try {
                        existingEncryptedConf = JSON.parse(plugin.dbItem.configuration);
                    } catch (err) {
                        logger.error(`Error parsing existing encrypted configuration for plugin ${plugin.id}. err: ${err}`, err);
                    }
                }
                
                // Check if configuration actually changed (ignoring secret placeholders)
                let changed = false;
                for (const key in newConf) {
                    // For secret values, if they sent the placeholder, don't consider it changed
                    let isSecretPlaceholder = false;
                    if (plugin.confDescriptions) {
                        const desc = plugin.confDescriptions.find(d => d.key === key);
                        if (desc && desc.secretValue === true && newConf[key] === "***SECRET_VALUE_SET***") {
                            isSecretPlaceholder = true;
                        }
                    }
                    
                    if (!isSecretPlaceholder && newConf[key] !== oldConf[key]) {
                        changed = true;
                        break;
                    }
                }
                
                if (changed) {
                    logger.info(`Plugin configuration changed. Updating`);
                    
                    // Build runtime configuration by handling secret placeholders
                    let runtimeConf = JSON.parse(JSON.stringify(newConf)); // start with new config
                    if (plugin.confDescriptions) {
                        for (const desc of plugin.confDescriptions) {
                            if (desc.secretValue === true && desc.dataType === 'string') {
                                const key = desc.key;
                                if (runtimeConf[key] === "***SECRET_VALUE_SET***") {
                                    // Keep existing decrypted value
                                    if (oldConf[key] !== undefined) {
                                        runtimeConf[key] = oldConf[key];
                                    } else {
                                        runtimeConf[key] = "";
                                    }
                                }
                                // For other values (empty string or new values), use as provided
                            }
                        }
                    }
                    plugin.configuration = runtimeConf;
                    
                    // Handle secret value placeholders for database storage
                    let processedConf = newConf;
                    if (plugin.confDescriptions) {
                        processedConf = plugin.handleSecretValuesForUpdate(newConf, existingEncryptedConf, plugin.confDescriptions);
                    }
                    
                    // Encrypt secret values before saving to database (but preserve already encrypted ones)
                    let encryptedConf = processedConf;
                    if (plugin.confDescriptions) {
                        const hasSecrets = plugin.confDescriptions.some(desc => desc.secretValue === true);
                        if (hasSecrets) {
                            logger.info(`Plugin ${plugin.id}: Processing secret configuration values before saving`);
                        }
                        encryptedConf = plugin.encryptSecretValuesForUpdate(processedConf, plugin.confDescriptions);
                    }
                    
                    plugin.dbItem.configuration = JSON.stringify(encryptedConf);
                    logger.info(`Plugin ${plugin.id} configuration changed. keys: ${Object.keys(newConf).join(", ")}`);
                    await plugin.dbItem.save();
                    // if (plugin.active) {
                        logger.info(`Plugin configuration changed. Restarting plugin`);
                        // await plugin.deinit(false);
                        // await plugin.init();
                        Plugin.sendMessage({command: "init", pluginId: id});
                    // }
                }
            }
            if (req.params.active === undefined) {
                // configuration-only save: leave the active state alone
            } else if (req.params.active && !plugin.active) {
                plugin.active = true;
                plugin.dbItem.active = 1;
                //await plugin.init();
                await plugin.dbItem.save();
                // recorded before the async init, so the Plugins page polls on any worker (see adminPages)
                await plugin.setAdminPages({ status: 'pending' }, true);
                Plugin.sendMessage({command: "init", pluginId: id});
                eventLog.logAdminEvent(req && req.nubodata && req.nubodata.adminLogin,
                    eventLog.EV_CONST.EV_PLUGIN_START, null, null,
                    `Started plugin ${plugin.name || id} (id: ${id})`, eventLog.EV_CONST.INFO);
            } else if (!req.params.active && plugin.active) {
                plugin.active = false;
                plugin.dbItem.active = 0;
                await plugin.dbItem.save();
                Plugin.sendMessage({command: "init", pluginId: id});
                // await plugin.deinit(true);
                // Common.redisClient.publish("plugin", `deinit:${this.id}`);
                eventLog.logAdminEvent(req && req.nubodata && req.nubodata.adminLogin,
                    eventLog.EV_CONST.EV_PLUGIN_STOP, null, null,
                    `Stopped plugin ${plugin.name || id} (id: ${id})`, eventLog.EV_CONST.WARN);
            }




            logger.info(`Plugin update: ${id}. active: ${plugin.active}`);

            res.send({
                status: Common.STATUS_OK,
                message: "Request was fulfilled",
            });
        } catch (err) {
            logger.error(`Error update plugin: ${err}`,err);
            res.send({
                status: Common.STATUS_ERROR,
                message: "Internal error"
            });
        }

    }



    /**
     * Create sandbox folder for new plugin package
     * @returns folderName
     */
    static async createUploadSandbox() {
        //Plugin.pluginsFolder
        let folderName = `sandbox_${crypto.randomBytes(32).toString('hex')}`;
        let sandboxPath = path.join(Plugin.pluginsFolder,folderName);
        logger.info(`createUploadSandbox: ${sandboxPath}`);
        await fs.mkdir(sandboxPath, { recursive: true });
        return sandboxPath;
    }

    /**
     * Upload new or updated plugin package
     * @param {*} req
     * @param {*} res
     * @param {*} id null if new package or package name if existing package
     */
    static async upload(req,res,id) {
        try {
            let files = req.files;
            if (!files) {
                throw new Error(`Empty file list`);
            }
            if (!Plugin.pluginsLoaded) {
                await Plugin.loadFromDB()
            }
            let updatePlugin;
            if (id) {
                updatePlugin = Plugin.plugins[id];
                if (!updatePlugin) {
                    throw new Error(`Plugin not found: ${id}`);
                }
            }
            logger.info("Upload plugin: "+JSON.stringify(files,null,2));
            var fkeys = Object.keys(files);
            const uploadedIds = [];
            for (const fkey of fkeys) {
                const file = files[fkey];
                let sandboxPath = await Plugin.createUploadSandbox();
                let packagePath = path.join(sandboxPath,file.name);
                // copy file to sandbox folder
                let packageBuffer = await fs.readFile(file.path);
                await fs.writeFile(packagePath,packageBuffer);
                //await fs.copyFile(file.path,packagePath);

                // extract package file
                try {

                    let mainPackage = await Plugin.buildPluginFolder(sandboxPath,packagePath,updatePlugin,id);
                    let packageId = mainPackage.name;
                    if (typeof packageId !== 'string' || !Plugin.PLAIN_ID_RE.test(packageId)) {
                        // the id names the plugin's folders (plugin_<id>, src/plugins/<id>): no @scope/, no path
                        throw new Error(`plugin id must be a plain npm name (no @scope/ or path): ${packageId}`);
                    }

                    // validate package
                    let moduleJS = path.join(sandboxPath,mainPackage.main);
                    let module =  originalRequire.require(moduleJS);
                    try {
                        let pluginModule = module.getPluginModule();
                        if (!pluginModule) {
                            throw new Error("Plugin module not found in package");
                        }
                        if (typeof pluginModule.init !== 'function') {
                            throw new Error("Init not found in plugin module");
                        }
                        
                        // Validate confDescriptions if present
                        if (pluginModule.getConfDesciptions) {
                            const confDescriptions = pluginModule.getConfDesciptions();
                            if (Array.isArray(confDescriptions)) {
                                for (const desc of confDescriptions) {
                                    if (desc.secretValue === true && desc.dataType !== 'string') {
                                        throw new Error(`Configuration '${desc.key}': secretValue can only be true for string dataType`);
                                    }
                                }
                            }
                        }
                    } finally {
                        originalRequire.unrequire(moduleJS);
                    }

                    logger.info(`Plugin module validated!`);
                    if (updatePlugin) {
                        // stop the running plugin only now that the new package is valid (FLAG 0-8)
                        await updatePlugin.deinit(false);
                    }
                    // rename sandbox folder to plugin folder
                    let pluginFolderName = `plugin_${packageId}`;
                    let pluginFolderPath = path.join(Plugin.pluginsFolder,pluginFolderName);
                    if (updatePlugin) {
                        try {
                            await fs.rm(pluginFolderPath,{recursive: true});
                        } catch (err) {

                        }
                    }
                    logger.info(`pluginFolderPath: ${pluginFolderPath}`);
                    await fs.rename(sandboxPath,pluginFolderPath);

                    // create hash from package buffer
                    const packagehash = crypto.createHash('sha256').update(packageBuffer).digest('hex').toLowerCase();
                    await fs.writeFile(path.join(pluginFolderPath,"packagehash"),packagehash,"utf-8");

                    if (updatePlugin) {
                        updatePlugin.dbItem.version = mainPackage.version;
                        updatePlugin.dbItem.name = mainPackage.name;
                        updatePlugin.dbItem.description = mainPackage.description;
                        updatePlugin.dbItem.package = packageBuffer;
                        updatePlugin.dbItem.packagehash = packagehash;
                        await updatePlugin.dbItem.save();
                        updatePlugin.version = mainPackage.version;
                        updatePlugin.name = mainPackage.name;
                        updatePlugin.description = mainPackage.description;
                        // await updatePlugin.init();
                        eventLog.logAdminEvent(req && req.nubodata && req.nubodata.adminLogin,
                            eventLog.EV_CONST.EV_PLUGIN_INSTALL, null, null,
                            `Updated plugin package ${mainPackage.name} to version ${mainPackage.version} (id: ${packageId})`,
                            eventLog.EV_CONST.INFO);
                    } else {
                        // create db item
                        let dbItem = await Common.db.Plugins.create({
                            id: packageId,
                            version: mainPackage.version,
                            name: mainPackage.name,
                            description: mainPackage.description,
                            packagehash: packagehash,
                            package: packageBuffer
                        });
                        // let plugin = new Plugin(dbItem);
                        // initialize plugin
                        // await plugin.init();
                        eventLog.logAdminEvent(req && req.nubodata && req.nubodata.adminLogin,
                            eventLog.EV_CONST.EV_PLUGIN_INSTALL, null, null,
                            `Installed plugin ${mainPackage.name} version ${mainPackage.version} (id: ${packageId})`,
                            eventLog.EV_CONST.INFO);
                    }
                    // recorded before the async init, so the Plugins page polls on any worker (see adminPages)
                    if (Plugin.plugins[packageId]) {
                        await Plugin.plugins[packageId].setAdminPages({ status: 'pending' }, true);
                    } else {
                        const stub = {
                            id: packageId, version: mainPackage.version, name: mainPackage.name,
                            // the plugins table's active defaults to 1: a new upload is initialised (active) at once
                            description: mainPackage.description, active: true,
                            status: Plugin.PLUGIN_STATUS_NOT_ACTIVE, error: "", adminPages: { status: 'pending' }
                        };
                        Plugin.pendingUploads.set(packageId, Object.assign({ at: Date.now() }, stub));
                        await AdminPagesStore.addPendingUpload(stub);
                        await AdminPagesStore.set(packageId, { status: 'pending' });
                    }
                    // send init message to plugin managers
                    Plugin.sendMessage({command: "init", pluginId: packageId});
                    //Common.redisClient.publish("plugin", `init:${packageId}`);
                    uploadedIds.push(packageId);

                } catch (err) {
                    if (err instanceof commonUtils.ExecCmdError) {
                        logger.info(`Error extracting package. stdout: ${err.stdout}, stderr: ${err.stderr}`);
                    }
                    // a failed upload leaves no sandbox behind (FLAG 0-7); after the rename it is already gone
                    await fs.rm(sandboxPath, { recursive: true, force: true }).catch((rmErr) => {
                        logger.error(`Error removing upload sandbox ${sandboxPath}: ${rmErr}`);
                    });
                    throw err;
                }

            }
            let retObj = {
                status: Common.STATUS_OK,
                message: "Uploaded",
                id: uploadedIds[0]
            };
            res.send(retObj);
        } catch (err) {
            logger.error(`Upload error: ${err}`,err);
            res.send({
                status: Common.STATUS_ERROR,
                message: `Error: ${err}`
            });
        }
    }

    /**
     * Extract the plugin package in th plugin path and configure its main package.json file
     * @param {*} pluginPath
     * @param {*} packagePath
     * @param {*} updatePlugin optional - if we updating existing plugin
     * @param {*} id - optional - the updated plugin id
     * @returns
     */
    static async buildPluginFolder(pluginPath,packagePath,updatePlugin,id) {
        let env = process.env;
        if (Common.nodePath) {
            env.PATH = `${Common.nodePath}:${env.PATH}`;
        }
        if (packagePath.endsWith("offline.tgz")) {
            // extract offline packages with all dependencies
            logger.info(`Extracting offline package: ${packagePath}`);
            let {stdout , stderr} = await commonUtils.execCmd("tar",["-xzf",packagePath],{  cwd: pluginPath, env});
            logger.info(`Package extracted. stdout: ${stdout}, stderr: ${stderr}`);
        } else {
            // extract package and install dependenciess
            let initRet = await commonUtils.execCmd("npm",["init","-y"],{  cwd: pluginPath, env});
            // logger.info(`NPM init. stdout: ${initRet.stdout}, stderr: ${initRet.stderr}`);
            let {stdout , stderr} = await commonUtils.execCmd("npm",["i",packagePath],{  cwd: pluginPath, env});
            logger.info(`Package extracted. stdout: ${stdout}, stderr: ${stderr}`);
        }

        let packageJsonMain = await fs.readFile(path.join(pluginPath,"package.json"),"utf-8");
        // logger.info(`Main package.json: ${packageJsonMain}`);
        let mainPackage = JSON.parse(packageJsonMain);
        let dependenciesKeys = Object.keys(mainPackage.dependencies); //"dependencies"
        if (!dependenciesKeys || !dependenciesKeys[0]) {
            throw new Error(`Cannot find module (empty dependencies)`);
        }
        let packageId = dependenciesKeys[0];
        logger.info(`packageId found: ${packageId}`);
        if (updatePlugin) {
            if (id != packageId) {
                throw new Error(`Uploaded id (${packageId}) is not the same as plugin id (${id})!`);
            }
            // the running plugin is stopped by upload() after the new package is validated (FLAG 0-8)
        } else if (Plugin.plugins[packageId]) {
            throw new Error(`Plugin with the same id (${packageId}) is already loaded!`);
        }
        // read package package.json
        let modulePath = path.join(pluginPath,"node_modules",packageId);
        let packageJsonModule = await fs.readFile(path.join(modulePath,"package.json"),"utf-8");
        logger.info(`Module package.json: ${packageJsonModule}`);
        let modulePackage = JSON.parse(packageJsonModule);

        mainPackage.main = path.join("node_modules",packageId,modulePackage.main);
        if (modulePackage.types) {
            mainPackage.types = path.join("node_modules",packageId,modulePackage.types);
        }
        mainPackage.name = modulePackage.name;
        mainPackage.description = modulePackage.description;
        mainPackage.author = modulePackage.author;
        mainPackage.version = modulePackage.version;
        mainPackage.license = modulePackage.license;
        packageJsonMain = JSON.stringify(mainPackage,null,2);
        await fs.writeFile(path.join(pluginPath,"package.json"),packageJsonMain);

        return mainPackage;
    }

    /**
     * Get all plugin session types
     * @returns
     */
    static getSessionTypes() {
        let ret = [];
        for (const id in Plugin.plugins) {
            const plugin = Plugin.plugins[id];
            if (plugin.status == Plugin.PLUGIN_STATUS_LOADED && plugin.sessionType) {
                if (!Array.isArray(plugin.sessionType)) {
                    plugin.sessionType = [plugin.sessionType];
                }
                for (const sessionType of plugin.sessionType) {
                    const item = {
                        ...sessionType,
                        value : `plugin:${id}:${sessionType.value}`,
                        pluginId: id,
                        plugin: plugin
                    }
                    ret.push(item);
                }
            }
        }
        return ret;
    }


    /**
     * Add public server to all plugins with public server handlers
     * @param {*} server
     */
    static addPublicServer(server) {
        // Mount a dedicated Router for plugin routes. Its position in the
        // parent app stack is fixed at mount time, so plugin routes added
        // and removed at runtime always match before catch-all routes
        // registered later (e.g. /api/:objectType/... in setPlatformServiceServer).
        const pluginRouter = express.Router();
        // Restify-compatible HTTP verb aliases. Plugins are written against the
        // legacy restify server API, which exposes .del()/.opts(); a plain Express
        // Router only defines .delete()/.options(). Without these aliases,
        // router[handler.method] is undefined for del/opts handlers and
        // addPublicServerHandlers throws "router[method] is not a function".
        pluginRouter.del = pluginRouter.delete;
        pluginRouter.opts = pluginRouter.options;
        server.use(pluginRouter);
        const entry = { server, pluginRouter };
        Plugin.publicServers.push(entry);
        logger.info(`addPublicServer. server: ${server.name} Public servers: ${Plugin.publicServers.length} `);
        // update all plugins
        for (const id in Plugin.plugins) {
            const plugin = Plugin.plugins[id];
            if (plugin.status == Plugin.PLUGIN_STATUS_LOADED && plugin.pluginInitResponse  && plugin.pluginInitResponse.publicServerHandlers) {
                plugin.addPublicServerHandlers(entry);
            }
        }
    }



    /**
     * Call a function in the plugin module
     * If the plugin is not loaded or the function is not found an error is thrown
     * @param {*} fnName
     * @param  {...any} args
     * @returns the function return value
     */
    callFunc(fnName,...args) {
        if (this.status == Plugin.PLUGIN_STATUS_LOADED && this.pluginModule ) {
            if (fnName in this.pluginModule && typeof this.pluginModule[fnName] === "function") {
                return this.pluginModule[fnName](...args);
            } else {
                throw new Error(`callFunc. Error function (${fnName}) not found!`);
            }
        } else {
            throw new Error(`callFunc. Error plugin not loaded!`);
        }
    }

    static callPluginFunction(fnName,...args) {
        if (!Plugin.pluginsLoaded) {
            logger.info(`callPluginFunction. Error plugins not loaded!`);
            return;
        }
        for (const id in Plugin.plugins) {
            const plugin = Plugin.plugins[id];
            if (plugin.status == Plugin.PLUGIN_STATUS_LOADED && plugin.pluginModule ) {
                if (fnName in plugin.pluginModule && typeof plugin.pluginModule[fnName] === "function") {
                    plugin.pluginModule[fnName](...args);
                }
            }
        }
    }

    /**
     * Call the first plugin function found and that return true
     * In base that the plugin function return false, continue to the next plugins until one return trues
     * @param {*} fnName
     * @param  {...any} args
     * @returns true if function found and returned true
     */
    static callFirstPluginFunction(fnName,...args) {
        if (!Plugin.pluginsLoaded) {
            logger.info(`callPluginFunction. Error plugins not loaded!`);
            return;
        }
        for (const id in Plugin.plugins) {
            const plugin = Plugin.plugins[id];
            if (plugin.status == Plugin.PLUGIN_STATUS_LOADED && plugin.pluginModule ) {
                if (fnName in plugin.pluginModule && typeof plugin.pluginModule[fnName] === "function") {
                    console.log(`callFirstPluginFunction. plugin: ${plugin.name}, fnName: ${fnName}`);
                    let ret = plugin.pluginModule[fnName](...args);
                    console.log(`callFirstPluginFunction. plugin: ${plugin.name}, fnName: ${fnName}, ret: ${ret}`);
                    if (ret == true) {
                        return ret;
                    }
                }
            }
        }
        return false;
    }

    static handleRestApiRequest(...args) {
        if (!Plugin.pluginsLoaded) {
            logger.info(`handleRestApiRequest. Error plugins not loaded!`);
            return;
        }
        const fnName = 'handleRestApiRequest';
        for (const id in Plugin.plugins) {
            const plugin = Plugin.plugins[id];
            if (plugin.status == Plugin.PLUGIN_STATUS_LOADED && plugin.pluginModule ) {
                if (fnName in plugin.pluginModule && typeof plugin.pluginModule[fnName] === "function") {
                    let ret = plugin.pluginModule[fnName](...args);
                    //this.vm.run(`pluginModule.init(coreModule)`);
                    // plugin.vm.sandbox[`${fnName}_args`] = args;
                    // let ret = plugin.vm.run(`module.exports = pluginModule.${fnName}(...${fnName}_args)`);
                    // logger.info(`handleRestApiRequest for plugin ${plugin.name}, ret: ${ret}`);
                    if (ret == true) {
                        return ret;
                    }
                }
            }
        }
        return false;
    }

    /**
     * Encrypt secret values in configuration based on confDescriptions
     * @param {Object} configuration - The configuration object
     * @param {Array} confDescriptions - Array of configuration descriptions
     * @returns {Object} - Configuration with secret values encrypted
     */
    encryptSecretValues(configuration, confDescriptions) {
        if (!configuration || !confDescriptions) {
            return configuration;
        }

        // Check if there are any secret values to encrypt
        const hasSecretValues = confDescriptions.some(desc => desc.secretValue === true && desc.dataType === 'string');
        if (!hasSecretValues) {
            return configuration;
        }

        const encrypted = JSON.parse(JSON.stringify(configuration)); // deep clone
        
        for (const desc of confDescriptions) {
            if (desc.secretValue === true && desc.dataType === 'string' && encrypted[desc.key]) {
                // Only encrypt if not already encrypted
                if (typeof encrypted[desc.key] === 'string' && encrypted[desc.key].indexOf("enc:") !== 0) {
                    encrypted[desc.key] = Common.enc(encrypted[desc.key]);
                }
            }
        }
        
        return encrypted;
    }

    /**
     * Decrypt secret values in configuration based on confDescriptions
     * @param {Object} configuration - The configuration object
     * @param {Array} confDescriptions - Array of configuration descriptions
     * @returns {Object} - Configuration with secret values decrypted
     */
    decryptSecretValues(configuration, confDescriptions) {
        if (!configuration || !confDescriptions) {
            return configuration;
        }

        // Check if there are any secret values to decrypt
        const hasSecretValues = confDescriptions.some(desc => desc.secretValue === true && desc.dataType === 'string');
        if (!hasSecretValues) {
            return configuration;
        }

        const decrypted = JSON.parse(JSON.stringify(configuration)); // deep clone
        
        for (const desc of confDescriptions) {
            if (desc.secretValue === true && desc.dataType === 'string' && decrypted[desc.key]) {
                // Only decrypt if encrypted
                if (typeof decrypted[desc.key] === 'string' && decrypted[desc.key].indexOf("enc:") === 0) {
                    decrypted[desc.key] = Common.dec(decrypted[desc.key]);
                }
            }
        }
        
        return decrypted;
    }

    /**
     * Filter secret values for API response
     * @param {Object} configuration - The configuration object
     * @param {Array} confDescriptions - Array of configuration descriptions
     * @returns {Object} - Configuration with secret values replaced by indicators
     */
    filterSecretValuesForResponse(configuration, confDescriptions) {
        if (!configuration || !confDescriptions) {
            return configuration;
        }

        // Check if there are any secret values to filter
        const hasSecretValues = confDescriptions.some(desc => desc.secretValue === true && desc.dataType === 'string');
        if (!hasSecretValues) {
            return configuration;
        }

        const filtered = JSON.parse(JSON.stringify(configuration)); // deep clone
        
        for (const desc of confDescriptions) {
            if (desc.secretValue === true && desc.dataType === 'string') {
                if (filtered[desc.key] !== undefined) {
                    // Replace secret value with indicator of whether it's empty or not
                    const hasValue = filtered[desc.key] && filtered[desc.key].length > 0;
                    filtered[desc.key] = hasValue ? "***SECRET_VALUE_SET***" : "";
                }
            }
        }
        
        return filtered;
    }

    /**
     * Handle secret values during configuration updates
     * If a secret value is set to "***SECRET_VALUE_SET***", preserve the existing encrypted value
     * @param {Object} newConfiguration - The new configuration from the frontend
     * @param {Object} existingEncryptedConfiguration - The existing encrypted configuration from database
     * @param {Array} confDescriptions - Array of configuration descriptions
     * @returns {Object} - Configuration ready for encryption/saving
     */
    handleSecretValuesForUpdate(newConfiguration, existingEncryptedConfiguration, confDescriptions) {
        if (!newConfiguration || !confDescriptions) {
            return newConfiguration;
        }

        // Check if there are any secret values to handle
        const hasSecretValues = confDescriptions.some(desc => desc.secretValue === true && desc.dataType === 'string');
        if (!hasSecretValues) {
            return newConfiguration;
        }

        const processed = JSON.parse(JSON.stringify(newConfiguration)); // deep clone
        
        for (const desc of confDescriptions) {
            if (desc.secretValue === true && desc.dataType === 'string') {
                const key = desc.key;
                if (processed[key] === "***SECRET_VALUE_SET***") {
                    // Preserve existing encrypted value - don't change it
                    if (existingEncryptedConfiguration && existingEncryptedConfiguration[key]) {
                        // Use the existing encrypted value directly
                        processed[key] = existingEncryptedConfiguration[key];
                        logger.info(`Plugin configuration update: Preserving existing secret value for key '${key}'`);
                    } else {
                        // No existing value, set to empty
                        processed[key] = "";
                        logger.info(`Plugin configuration update: No existing secret value for key '${key}', setting to empty`);
                    }
                } else if (processed[key] === "") {
                    // Explicitly setting to empty - allow it
                    logger.info(`Plugin configuration update: Setting secret value for key '${key}' to empty`);
                } else if (processed[key] && processed[key].length > 0) {
                    // New value provided - will be encrypted normally
                    logger.info(`Plugin configuration update: New secret value provided for key '${key}'`);
                }
            }
        }
        
        return processed;
    }

    /**
     * Encrypt secret values in configuration based on confDescriptions
     * Modified to skip values that are already encrypted (preserve existing encrypted values)
     * @param {Object} configuration - The configuration object
     * @param {Array} confDescriptions - Array of configuration descriptions
     * @returns {Object} - Configuration with secret values encrypted
     */
    encryptSecretValuesForUpdate(configuration, confDescriptions) {
        if (!configuration || !confDescriptions) {
            return configuration;
        }

        // Check if there are any secret values to encrypt
        const hasSecretValues = confDescriptions.some(desc => desc.secretValue === true && desc.dataType === 'string');
        if (!hasSecretValues) {
            return configuration;
        }

        const encrypted = JSON.parse(JSON.stringify(configuration)); // deep clone
        
        for (const desc of confDescriptions) {
            if (desc.secretValue === true && desc.dataType === 'string' && encrypted[desc.key]) {
                // Only encrypt if not already encrypted (skip preserved encrypted values)
                if (typeof encrypted[desc.key] === 'string' && encrypted[desc.key].indexOf("enc:") !== 0) {
                    encrypted[desc.key] = Common.enc(encrypted[desc.key]);
                }
                // If it's already encrypted (starts with "enc:"), leave it as is (preserved value)
            }
        }
        
        return encrypted;
    }
}

/** tests: this module's logger */
Plugin.__logger = logger;

module.exports = Plugin;