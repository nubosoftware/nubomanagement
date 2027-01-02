"use strict";

/**
 * IP allowlist of the admin area (one list for the whole system). When it is on, only the listed addresses can log in
 * to the Admin Portal, load its pages or use an admin token. End users are not affected.
 * Exact addresses only: no ranges, wildcards or 0.0.0.0 / ::.
 * Locked out? On the management server: node src/scripts/adminIpAllowlist.js off
 */
const Common = require('./common.js');
const logger = Common.getLogger(__filename);
const { normalizeIp, getClientIp } = require('./clientIp.js');

const CONFIG_ID = 1;
const CACHE_MS = 5000;          // other processes see a change within this time
const BLOCK_EVENT_MS = 60000;   // one event per address per minute: an open console polls every few seconds
const DENIED_MESSAGE = 'Access to the Admin Portal is not allowed from this IP address';

let cache = null;
let cacheTime = 0;
const lastBlockEvent = new Map();

/** @returns {string} the canonical address, '' when it cannot be on the list */
function parseEntry(raw) {
    const ip = normalizeIp(raw);
    return (ip === '0.0.0.0' || ip === '::') ? '' : ip;
}

async function load() {
    const config = await Common.db.AdminAccessConfig.findOne({ where: { id: CONFIG_ID } });
    const rows = await Common.db.AdminIpAllowlist.findAll({ order: [['createdat', 'ASC'], ['ip', 'ASC']] });
    return {
        enabled: !!(config && Number(config.ipallowlist) === 1),
        entries: rows.map(r => ({ ip: r.ip, description: r.description || '', createdby: r.createdby || '', createdat: r.createdat }))
    };
}

function invalidate() {
    cache = null;
}

async function getCached() {
    const now = Date.now();
    if (!cache || now - cacheTime >= CACHE_MS || now < cacheTime) {
        cache = await load();
        cacheTime = now;
    }
    return cache;
}

/**
 * @param {object} req
 * @returns {Promise<boolean>} false when the allowlist is on and the request comes from another address. Rejects when
 *   the list cannot be read: the caller must refuse the request.
 */
async function isAllowed(req) {
    const list = await getCached();
    if (!list.enabled) {
        return true;
    }
    const ip = getClientIp(req);
    return ip !== '' && list.entries.some(e => e.ip === ip);
}

/** Record a refused request in the event log, at most once a minute per address. */
function logBlocked(req, email, domain) {
    const ip = getClientIp(req) || 'unknown';
    const now = Date.now();
    if (now - (lastBlockEvent.get(ip) || 0) < BLOCK_EVENT_MS) {
        return;
    }
    if (lastBlockEvent.size > 1000) {
        lastBlockEvent.clear();
    }
    lastBlockEvent.set(ip, now);
    logger.warn(`Admin Portal access refused by the IP allowlist: ${ip}`);
    const eventLog = require('./eventLog.js');
    eventLog.createEvent(eventLog.EV_CONST.EV_ADMIN_IP_BLOCKED, email || '', domain || Common.siteAdminDomain || '',
        `Admin Portal access refused, IP address not on the allowlist: ${ip}`, eventLog.EV_CONST.WARN, null, null, ip)
        .catch(() => {});
}

/** Express middleware for the console's static pages. */
function guardPages(req, res, next) {
    isAllowed(req).catch(err => {
        logger.error(`adminIpAllowlist: cannot read the list: ${err}`);
        return false;
    }).then(ok => {
        if (ok) {
            return next();
        }
        logBlocked(req);
        res.writeHead(403, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end(`${DENIED_MESSAGE}\n`);
    });
}

async function setEnabled(enabled) {
    await Common.db.AdminAccessConfig.upsert({ id: CONFIG_ID, ipallowlist: enabled ? 1 : 0 });
    invalidate();
}

/** The list belongs to the whole system: only a site admin changes it (or the admin of an installation with one org). */
async function canManage(adminLogin) {
    if (Number(adminLogin.getSiteAdmin()) === 1) {
        return true;
    }
    return !Common.siteAdminDomain && (await Common.db.Orgs.count()) === 1;
}

/** GET / POST / PUT / DELETE api/security/adminIpAllowlist. The caller checked the "/ w" permission. */
async function api(req, res) {
    const eventLog = require('./eventLog.js');
    const EV_CONST = eventLog.EV_CONST;
    const adminLogin = req.nubodata.adminLogin;
    const fail = message => res.send({ status: '0', message });
    const audit = info => eventLog.logAdminEvent(adminLogin, EV_CONST.EV_SECURITY_CONFIG_CHANGE, null, null, info, EV_CONST.WARN);
    try {
        const manage = await canManage(adminLogin);
        const clientIp = getClientIp(req);
        if (!manage) {
            if (req.method === 'GET') {
                return res.send({ status: '1', canManage: false });
            }
            return fail('Only a site administrator can change the IP allowlist');
        }
        const list = await load();
        const has = ip => list.entries.some(e => e.ip === ip);
        const p = req.params;

        if (req.method === 'GET') {
            return res.send({ status: '1', canManage: true, enabled: list.enabled, entries: list.entries, clientIp });
        }
        if (req.method === 'POST' && p.enabled !== undefined) {
            const enabled = p.enabled === true || p.enabled === 'true' || p.enabled === 1 || p.enabled === '1';
            if (enabled && !has(clientIp)) {
                return fail(`Add your own IP address (${clientIp || 'unknown'}) before you turn the allowlist on`);
            }
            await setEnabled(enabled);
            await audit(`Security: Admin Portal IP allowlist turned ${enabled ? 'on' : 'off'}`);
            return res.send({ status: '1' });
        }

        const description = String(p.description || '').trim().substring(0, 255);
        if (req.method === 'PUT') {
            const ip = parseEntry(p.ip);
            if (!ip) return fail('Enter one exact IP address. Ranges, wildcards and 0.0.0.0 are not accepted');
            if (has(ip)) return fail('This IP address is already on the list');
            await Common.db.AdminIpAllowlist.create({ ip, description, createdby: adminLogin.getEmail(), createdat: new Date() });
            invalidate();
            await audit(`Security: IP address ${ip} added to the Admin Portal allowlist`);
            return res.send({ status: '1' });
        }

        const oldIp = parseEntry(req.method === 'POST' ? p.oldIp : p.ip);
        if (!oldIp || !has(oldIp)) return fail('This IP address is not on the list');
        const ownEntry = list.enabled && oldIp === clientIp;
        if (req.method === 'POST') {
            const ip = parseEntry(p.ip);
            if (!ip) return fail('Enter one exact IP address. Ranges, wildcards and 0.0.0.0 are not accepted');
            if (ip !== oldIp && has(ip)) return fail('This IP address is already on the list');
            if (ownEntry && ip !== oldIp) return fail('You cannot change the IP address you are using while the allowlist is on');
            await Common.db.AdminIpAllowlist.update({ ip, description }, { where: { ip: oldIp } });
            invalidate();
            await audit(`Security: Admin Portal allowlist entry ${oldIp} changed${ip !== oldIp ? ` to ${ip}` : ''}`);
            return res.send({ status: '1' });
        }
        if (req.method === 'DELETE') {
            if (ownEntry) return fail('You cannot delete the IP address you are using while the allowlist is on');
            await Common.db.AdminIpAllowlist.destroy({ where: { ip: oldIp } });
            invalidate();
            await audit(`Security: IP address ${oldIp} deleted from the Admin Portal allowlist`);
            return res.send({ status: '1' });
        }
        return fail('Invalid request');
    } catch (err) {
        logger.error(`adminIpAllowlist: ${err}`, err);
        return fail('Internal error');
    }
}

module.exports = { parseEntry, isAllowed, logBlocked, guardPages, setEnabled, load, invalidate, api, DENIED_MESSAGE };
