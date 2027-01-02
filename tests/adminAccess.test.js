"use strict";

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { normalizeIp, getClientIp } = require('../src/clientIp.js');
const { hasSequence, checkAdminPassword } = require('../src/adminPasswordPolicy.js');

const ME = '10.0.0.7';

function setup(t) {
    const rows = [];
    const events = [];
    const deletedTokens = [];
    let config = null;
    let user = { email: 'admin@example.test', isactive: 1, isadmin: 1, orgdomain: 'example.test' };
    const logger = { info() {}, warn() {}, error() {} };
    const common = {
        siteAdminDomain: 'example.test',
        getLogger: () => logger,
        db: {
            User: { findOne: async () => user },
            Orgs: { count: async () => 2 },
            AdminAccessConfig: { findOne: async () => config, upsert: async v => { config = v; } },
            AdminIpAllowlist: {
                findAll: async () => rows,
                create: async v => { rows.push(v); },
                update: async (v, { where }) => { Object.assign(rows.find(r => r.ip === where.ip), v); },
                destroy: async ({ where }) => { rows.splice(rows.findIndex(r => r.ip === where.ip), 1); }
            }
        }
    };
    t.mock.module('../src/common.js', { defaultExport: common });
    t.mock.module('../src/eventLog.js', {
        defaultExport: {
            EV_CONST: { EV_ADMIN_IP_BLOCKED: 41, EV_SECURITY_CONFIG_CHANGE: 'config', EV_LOGOUT: 'logout', EV_LOGIN_FAILED: 'failed', WARN: 'warning' },
            async createEvent(type, email, domain, info, level, callback, actor, clientip) { events.push({ type, email, info, clientip }); },
            async logAdminEvent(login, type, subject, domain, info) { events.push({ type, info }); }
        }
    });
    for (const m of ['adminIpAllowlist.js', 'adminAccess.js']) delete require.cache[require.resolve('../src/' + m)];
    const allowlist = require('../src/adminIpAllowlist.js');
    const access = require('../src/adminAccess.js');
    let alive = 1;
    const login = {
        siteAdmin: 1,
        getEmail: () => 'admin@example.test',
        getMainDomain: () => 'example.test',
        getSiteAdmin() { return this.siteAdmin; },
        delete(cb) { deletedTokens.push('t'); cb(null, alive); alive = 0; }
    };
    const req = (ip, extra = {}) => ({ headers: { 'x-client-ip': ip }, params: {}, nubodata: { adminLogin: login }, ...extra });
    const call = (method, params = {}, ip = ME) => new Promise(resolve => allowlist.api(req(ip, { method, params }), { send: resolve }));
    return { allowlist, access, login, req, call, rows, events, deletedTokens, set user(v) { user = v; } };
}

test('client addresses: one canonical text, nothing but exact addresses', () => {
    assert.equal(normalizeIp('::ffff:10.0.0.7'), ME);
    assert.equal(normalizeIp(' 10.0.0.7 '), ME);
    assert.equal(normalizeIp('2001:DB8:0:0::1'), '2001:db8::1');
    for (const bad of ['10.0.0.0/24', '10.0.0.*', '10.0.0.1-9', '10.0.0', 'example.test', '', null, undefined, ['10.0.0.1', '10.0.0.2']]) {
        assert.equal(normalizeIp(bad), '', String(bad));
    }
    assert.equal(getClientIp({ headers: {}, socket: { remoteAddress: '::ffff:10.0.0.7' } }), ME);
    assert.equal(getClientIp({ connection: {} }), '');
});

test('password sequences of three or more are refused anywhere in the password', () => {
    for (const bad of ['Admin!1234', 'x2345x', 'x4321x', 'x789x', 'xbcdx', 'xZYXx', 'xqwex', 'xsdfgx', '!0123']) assert.ok(hasSequence(bad), bad);
    for (const good of ['Admin!1357', 'x12x34x', 'x1a2b3', 'Zk!90ab7', 'x8901']) assert.ok(!hasSequence(good), good);
    const config = { minLength: 9, noSequentialChars: true };
    assert.match(checkAdminPassword('Admin!1234', 'a@b.c', config), /sequential/);
    assert.equal(checkAdminPassword('Admin!1234', 'a@b.c', { minLength: 9, noSequentialChars: false }), null);
    assert.match(checkAdminPassword('1234', 'a@b.c', config), /at least 9/);
});

test('allowlist: off lets everyone in, on only the listed addresses', async t => {
    const c = setup(t);
    assert.equal(await c.allowlist.isAllowed(c.req('10.9.9.9')), true);
    assert.equal((await c.call('POST', { enabled: true })).status, '0');        // own address missing
    assert.equal((await c.call('PUT', { ip: ME })).status, '1');
    assert.equal((await c.call('POST', { enabled: true })).status, '1');
    assert.equal(await c.allowlist.isAllowed(c.req('::ffff:' + ME)), true);
    assert.equal(await c.allowlist.isAllowed(c.req('10.9.9.9')), false);
    assert.equal(await c.allowlist.isAllowed(c.req('')), false);
});

test('allowlist: ranges, wildcards, 0.0.0.0 and duplicates are refused', async t => {
    const c = setup(t);
    for (const ip of ['0.0.0.0', '::', '10.0.0.0/8', '10.0.0.*', '*', '', '10.0.0.1-10.0.0.5']) {
        assert.equal((await c.call('PUT', { ip })).status, '0', ip);
    }
    assert.equal((await c.call('PUT', { ip: ME })).status, '1');
    assert.equal((await c.call('PUT', { ip: '::ffff:' + ME })).status, '0');
    assert.equal(c.rows.length, 1);
});

test('allowlist: an administrator cannot remove the address in use while it is on', async t => {
    const c = setup(t);
    await c.call('PUT', { ip: ME });
    await c.call('PUT', { ip: '10.0.0.8', description: 'office' });
    await c.call('POST', { enabled: true });
    assert.equal((await c.call('DELETE', { ip: ME })).status, '0');
    assert.equal((await c.call('POST', { oldIp: ME, ip: '10.0.0.9' })).status, '0');
    assert.equal((await c.call('POST', { oldIp: '10.0.0.8', ip: '10.0.0.9', description: 'new' })).status, '1');
    assert.equal((await c.call('DELETE', { ip: '10.0.0.9' })).status, '1');
    await c.call('POST', { enabled: false });
    assert.equal((await c.call('DELETE', { ip: ME })).status, '1');
});

test('allowlist: only a site administrator sees or changes it', async t => {
    const c = setup(t);
    await c.call('PUT', { ip: ME, description: 'secret office' });
    c.login.siteAdmin = 0;
    assert.deepEqual(await c.call('GET'), { status: '1', canManage: false });
    assert.equal((await c.call('PUT', { ip: '10.0.0.8' })).status, '0');
    assert.equal((await c.call('POST', { enabled: true })).status, '0');
    assert.equal((await c.call('DELETE', { ip: ME })).status, '0');
    assert.equal(c.rows.length, 1);
});

test('an admin request from another address is refused, with one event a minute', async t => {
    const c = setup(t);
    await c.call('PUT', { ip: ME });
    await c.call('POST', { enabled: true });
    assert.equal(await c.access.checkAdminRequest(c.req(ME), c.login), null);
    for (let i = 0; i < 3; i++) assert.equal(await c.access.checkAdminRequest(c.req('10.9.9.9'), c.login), c.allowlist.DENIED_MESSAGE);
    assert.deepEqual(c.events.filter(e => e.type === 41).map(e => e.clientip), ['10.9.9.9']);
    assert.deepEqual(c.deletedTokens, []);
});

test('a disabled, demoted or deleted admin loses the open session, logged once', async t => {
    for (const user of [{ isactive: 0, isadmin: 1 }, { isactive: 1, isadmin: 0 }, null]) {
        await t.test(JSON.stringify(user), async t => {
            const c = setup(t);
            assert.equal(await c.access.checkAdminRequest(c.req(ME), c.login), null);
            c.user = user;
            assert.ok(await c.access.checkAdminRequest(c.req(ME), c.login));
            assert.ok(await c.access.checkAdminRequest(c.req(ME), c.login));
            assert.equal(c.events.filter(e => e.type === 'logout').length, 1);
        });
    }
});

test('a login on a disabled admin account is logged; an unknown address or a plain user is not', async t => {
    const c = setup(t);
    assert.equal(await c.access.logDisabledAdminLogin('x@example.test', c.req(ME)), false);
    c.user = null;
    assert.equal(await c.access.logDisabledAdminLogin('x@example.test', c.req(ME)), false);
    c.user = { email: 'x@example.test', isactive: 0, isadmin: 0 };
    assert.equal(await c.access.logDisabledAdminLogin('x@example.test', c.req(ME)), false);
    assert.equal(c.events.length, 0);
    c.user = { email: 'x@example.test', isactive: 0, isadmin: 1, orgdomain: 'example.test' };
    assert.equal(await c.access.logDisabledAdminLogin('x@example.test', c.req(ME)), true);
    assert.deepEqual(c.events.map(e => [e.type, e.clientip]), [['failed', ME]]);
});
