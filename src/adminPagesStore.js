"use strict";

const Common = require('./common.js');
const logger = Common.getLogger(__filename);

/**
 * Shared (Redis) store of the plugins' admin pages status (Plugin#adminPages) and of the listing stubs of plugins
 * that were just uploaded, so every REST worker's GET api/plugins[/<id>] returns the same value (SysAid 13821 M5).
 *
 * Keys:
 * - plugin_adminPages_<pluginId>: JSON {status, message?, at}. Written by the static folders owner (staticOwner.js)
 *   for every status it computes, and by the worker that takes an activate / upload request (pending). TTL: pending
 *   10 min (PENDING_TTL_MS; an older pending also reads as none), building 6 h (BUILDING_TTL_MS: the owner rewrites
 *   every status at its startup), final states none. Removed when the plugin is deleted.
 * - plugin_pendingUploads: hash, field <pluginId> -> JSON listing stub {id, version, name, description, active,
 *   status, error, adminPages, at} of a plugin uploaded but not initialised in this process yet. A stub older than
 *   10 min is ignored and dropped; the hash itself expires 10 min after the last upload. A process lists the stub only
 *   while it does not know the plugin itself.
 *
 * Every call swallows errors (logged): the callers fall back to the process's own value. Without a Redis client
 * (tests, tools) every call is a no-op. Writes of one plugin are serialized, so they reach Redis in call order (the
 * client is a connection pool).
 */
const AdminPagesStore = {
    PREFIX: 'plugin_adminPages_',
    UPLOADS_KEY: 'plugin_pendingUploads',
    PENDING_TTL_MS: 10 * 60 * 1000,
    BUILDING_TTL_MS: 6 * 60 * 60 * 1000,

    /** tests: a fake client with get, mget, set, del, hset, hgetall, hdel, pexpire (promise API) */
    backend: null,
    _chains: new Map(),

    client() {
        return AdminPagesStore.backend || Common.redisClient || null;
    },

    key(pluginId) {
        return `${AdminPagesStore.PREFIX}${pluginId}`;
    },

    ttlOf(status) {
        if (status === 'pending') {
            return AdminPagesStore.PENDING_TTL_MS;
        }
        if (status === 'building') {
            return AdminPagesStore.BUILDING_TTL_MS;
        }
        return 0;
    },

    /** run fn after the earlier writes of this plugin */
    _serial(pluginId, fn) {
        const prev = AdminPagesStore._chains.get(pluginId) || Promise.resolve();
        const next = prev.then(fn).catch((err) => {
            logger.warn(`adminPagesStore: plugin ${pluginId}: ${err}`);
        });
        AdminPagesStore._chains.set(pluginId, next);
        next.then(() => {
            if (AdminPagesStore._chains.get(pluginId) === next) {
                AdminPagesStore._chains.delete(pluginId);
            }
        });
        return next;
    },

    /**
     * Record a plugin's admin pages status
     * @param {string} pluginId
     * @param {{status: string, message?: string}} adminPages
     */
    set(pluginId, adminPages) {
        const c = AdminPagesStore.client();
        if (!c || !adminPages) {
            return Promise.resolve();
        }
        const value = JSON.stringify(Object.assign({}, adminPages, { at: Date.now() }));
        const ttl = AdminPagesStore.ttlOf(adminPages.status);
        return AdminPagesStore._serial(pluginId, () => (ttl ? c.set(AdminPagesStore.key(pluginId), value, 'PX', ttl) :
            c.set(AdminPagesStore.key(pluginId), value)));
    },

    /** Forget a plugin's status and its upload stub (plugin deleted, or its upload has no DB row) */
    remove(pluginId) {
        const c = AdminPagesStore.client();
        if (!c) {
            return Promise.resolve();
        }
        return AdminPagesStore._serial(pluginId, async () => {
            await c.del(AdminPagesStore.key(pluginId));
            await c.hdel(AdminPagesStore.UPLOADS_KEY, pluginId);
        });
    },

    /** A stored record as adminPages, or null (missing, invalid, or pending past its TTL -> none) */
    parse(raw) {
        if (!raw) {
            return null;
        }
        try {
            const rec = JSON.parse(raw);
            if (!rec || typeof rec.status !== 'string') {
                return null;
            }
            const { at, ...adminPages } = rec;
            if (adminPages.status === 'pending' && !(Date.now() - at <= AdminPagesStore.PENDING_TTL_MS)) {
                return { status: 'none' };
            }
            return adminPages;
        } catch (err) {
            return null;
        }
    },

    /**
     * The recorded status of these plugins
     * @param {string[]} pluginIds
     * @returns {Promise<Map<string, object>>} id -> adminPages (only the ones recorded)
     */
    async getMany(pluginIds) {
        const out = new Map();
        const c = AdminPagesStore.client();
        if (!c || !pluginIds.length) {
            return out;
        }
        try {
            const raws = await c.mget(pluginIds.map((id) => AdminPagesStore.key(id)));
            pluginIds.forEach((id, i) => {
                const v = AdminPagesStore.parse(raws && raws[i]);
                if (v) {
                    out.set(id, v);
                }
            });
        } catch (err) {
            logger.warn(`adminPagesStore: cannot read the admin pages status: ${err}`);
        }
        return out;
    },

    async get(pluginId) {
        return (await AdminPagesStore.getMany([pluginId])).get(pluginId) || null;
    },

    /** Record the listing stub of a plugin just uploaded */
    async addPendingUpload(stub) {
        const c = AdminPagesStore.client();
        if (!c) {
            return;
        }
        try {
            await c.hset(AdminPagesStore.UPLOADS_KEY, stub.id, JSON.stringify(Object.assign({}, stub, { at: Date.now() })));
            await c.pexpire(AdminPagesStore.UPLOADS_KEY, AdminPagesStore.PENDING_TTL_MS);
        } catch (err) {
            logger.warn(`adminPagesStore: cannot record the upload of plugin ${stub.id}: ${err}`);
        }
    },

    /**
     * Listing stubs of uploaded plugins younger than PENDING_TTL_MS (older ones are dropped)
     * @returns {Promise<object[]>} stubs (with their "at")
     */
    async pendingUploads() {
        const c = AdminPagesStore.client();
        if (!c) {
            return [];
        }
        try {
            const all = (await c.hgetall(AdminPagesStore.UPLOADS_KEY)) || {};
            const out = [];
            for (const [id, raw] of Object.entries(all)) {
                let stub = null;
                try {
                    stub = JSON.parse(raw);
                } catch (err) {
                    stub = null;
                }
                if (stub && stub.id === id && Date.now() - stub.at <= AdminPagesStore.PENDING_TTL_MS) {
                    out.push(stub);
                } else {
                    c.hdel(AdminPagesStore.UPLOADS_KEY, id).catch(() => {});
                }
            }
            return out;
        } catch (err) {
            logger.warn(`adminPagesStore: cannot read the uploaded plugins: ${err}`);
            return [];
        }
    },
};

module.exports = AdminPagesStore;
