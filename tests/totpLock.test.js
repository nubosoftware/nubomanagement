"use strict";

const assert = require('node:assert/strict');
const { test } = require('node:test');
const totp = require('totp-generator');

const secret = 'JBSWY3DPEHPK3PXP';
const now = Date.UTC(2026, 0, 1);
const statuses = {
    STATUS_ERROR: 0,
    STATUS_OK: 1,
    STATUS_PASSWORD_LOCK: 4,
    STATUS_EXPIRED_LOGIN_TOKEN: 2,
    STATUS_OTP_MAX_TRIES: 30,
    STATUS_PASSWORD_NOT_MATCH: 32,
    SECOND_AUTH_METHOD_OTP: 2
};

function setup(t, totpMaxFailures) {
    t.mock.timers.enable({ apis: ['Date'], now });
    const code = totp(secret);
    const wrongCode = code === '000000' ? '000001' : '000000';
    let pending = Promise.resolve();
    let attempts = 0;
    let locked = 0;
    let complete = true;
    let notifications = 0;
    const authenticated = [];
    const deleted = [];
    const events = [];
    const logger = { info() {}, error() {}, user() {}, device() {} };
    const activations = new Map([['a', secret], ['b', secret], ['new', '']]);
    const common = {
        ...statuses,
        otpMaxTries: 2,
        totpMaxFailures,
        otpLockDevice: false,
        encKey: 'k',
        enc: text => 'enc:' + Buffer.from(text).toString('hex') + ':iv',
        dec: text => Buffer.from(text.split(':')[1], 'hex').toString(),
        getLogger: () => logger,
        isEnterpriseEdition: () => false,
        sequelize: {
            transaction(run) {
                const transaction = { LOCK: { UPDATE: 'UPDATE' } };
                const result = pending.then(() => run(transaction));
                pending = result.catch(() => {});
                return result;
            }
        },
        db: {
            User: {
                async findOne() {
                    return {
                        totpattempts: attempts,
                        totplocked: locked,
                        async update(values) {
                            if (values.totpattempts !== undefined) attempts = values.totpattempts;
                            if (values.totplocked !== undefined) locked = values.totplocked;
                        }
                    };
                },
                async update(values) { attempts = values.totpattempts; }
            },
            Orgs: { async findOne() { return { deviceapprovaltype: 1 }; } },
            Activation: {
                async findOne({ where }) {
                    const token = activations.get(where.activationkey);
                    if (token === undefined) return null;
                    return {
                        otp_token: token,
                        async update(values) { activations.set(where.activationkey, values.otp_token); }
                    };
                },
                findAll({ where }) {
                    const token = activations.get(where.activationkey);
                    return { complete: callback => callback(null, [{ otp_token: token }]) };
                }
            }
        },
        redisClient: {
            exists(_key, callback) { callback(null, true); },
            del(key, callback) {
                deleted.push(key);
                callback(null);
            }
        }
    };

    function Login(token, callback) {
        const device = token.split(':')[0];
        this.loginParams = {
            secondauthmethod: common.SECOND_AUTH_METHOD_OTP,
            otptype: device === 'sms' ? '1' : '0',
            otpNuboCode: '654321'
        };
        this.getEmail = () => 'totp@example.test';
        this.getMainDomain = () => 'example.test';
        this.getActivationKey = () => device;
        this.getDeviceID = () => device;
        this.setValidSecondAuth = () => {};
        this.checkValidLogin = () => complete;
        this.setValidLogin = () => authenticated.push(token);
        this.increaseOtpCounter = () => {};
        this.getOtpCounter = () => 2;
        this.save = done => done(null);
        callback(null, this);
    }

    t.mock.module('../src/common.js', { defaultExport: common });
    t.mock.module('../src/login.js', { defaultExport: Login });
    t.mock.module('../src/ThreadedLogger.js', { defaultExport: function () { return logger; } });
    t.mock.module('../src/SmsNotification.js', { defaultExport: {} });
    t.mock.module('../src/locale.js', { defaultExport: {} });
    t.mock.module('../src/commonUtils.js', { defaultExport: {} });
    t.mock.module('../src/eventLog.js', {
        defaultExport: {
            EV_CONST: { EV_ACCOUNT_LOCKED: 'locked', EV_LOGIN_FAILED: 'failed', ERR: 'err', WARN: 'warning' },
            async createEvent(type, email, domain, info, level, callback, actor, clientip) { events.push([type, clientip]); }
        }
    });
    t.mock.module('../src/checkPasscode.js', {
        defaultExport: {
            async findUserSendLockNotification() {
                notifications++;
                return 1;
            }
        }
    });
    for (const module of ['otp.js', 'otpNubo.js', 'otpSecret.js', 'totpLock.js']) {
        try {
            delete require.cache[require.resolve('../src/' + module)];
        } catch (err) {
            if (err.code !== 'MODULE_NOT_FOUND') throw err;
        }
    }
    const { checkOtpAuth } = require('../src/otp.js');

    return {
        code,
        wrongCode,
        check(token, OTPCode) {
            return new Promise(resolve => {
                checkOtpAuth({
                    params: { loginToken: token, OTPCode },
                    headers: { 'x-client-ip': '::ffff:10.0.0.7' },
                    connection: {}
                }, { send: resolve });
            });
        },
        get attempts() { return attempts; },
        get events() { return events; },
        get storedSecret() { return key => activations.get(key); },
        set complete(value) { complete = value; },
        lock: require('../src/totpLock.js'),
        set limit(value) { common.totpMaxFailures = value; },
        get notifications() { return notifications; },
        authenticated,
        deleted
    };
}

test('the fifth consecutive wrong TOTP locks the account across devices and login tokens', async t => {
    const ctx = setup(t);
    for (const token of ['a:1', 'b:1', 'a:2', 'b:2']) {
        assert.equal((await ctx.check(token, ctx.wrongCode)).status, statuses.STATUS_PASSWORD_NOT_MATCH);
    }
    const locked = await ctx.check('a:3', ctx.wrongCode);
    assert.equal(locked.status, statuses.STATUS_PASSWORD_LOCK);
    assert.equal(locked.deviceapprovaltype, 1);
    assert.equal((await ctx.check('b:3', ctx.code)).status, statuses.STATUS_PASSWORD_LOCK);
    assert.deepEqual(ctx.authenticated, []);
    assert.deepEqual(ctx.deleted, ['login_a:3', 'login_b:3']);
    assert.equal(ctx.notifications, 1);
    assert.equal(ctx.attempts, 5);
});

test('a valid TOTP resets failures while enrolling an authenticator leaves them counted', async t => {
    const ctx = setup(t);
    for (let attempt = 0; attempt < 4; attempt++) await ctx.check('a:1', ctx.wrongCode);
    assert.equal((await ctx.check('new:1', secret)).status, statuses.STATUS_OK);
    assert.equal(ctx.attempts, 4);
    assert.equal((await ctx.check('b:1', ctx.code)).status, statuses.STATUS_OK);
    assert.equal(ctx.attempts, 0);
    assert.equal((await ctx.check('a:2', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_NOT_MATCH);
    assert.equal(ctx.attempts, 1);
});

test('simultaneous attempts reach one lock and send one notification', async t => {
    const ctx = setup(t);
    const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => ctx.check('a:' + i, ctx.wrongCode)));
    assert.deepEqual(replies.map(reply => reply.status), [32, 32, 32, 32, 4, 4]);
    assert.equal(ctx.attempts, 5);
    assert.equal(ctx.notifications, 1);
});

test('wrong SMS codes count towards the same lock, also after a new code was sent', async t => {
    const ctx = setup(t);
    for (let attempt = 0; attempt < 4; attempt++) {
        // the login token's own counter is over otpMaxTries: the app is told to offer a new code
        assert.equal((await ctx.check('sms:1', ctx.wrongCode)).status, statuses.STATUS_OTP_MAX_TRIES);
    }
    assert.equal((await ctx.check('sms:2', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_LOCK);
    assert.equal((await ctx.check('sms:3', '654321')).status, statuses.STATUS_PASSWORD_LOCK);
    assert.equal(ctx.notifications, 1);
    assert.deepEqual(ctx.authenticated, []);
    assert.deepEqual(ctx.deleted, ['login_sms:2', 'login_sms:3']);
    assert.deepEqual(ctx.events.at(-1), ['locked', '10.0.0.7']);
});

test('NIS example: three wrong passcodes, then two wrong codes reach a limit of five', async t => {
    for (const device of ['a', 'sms']) {
        await t.test(device, async t => {
            const ctx = setup(t);
            for (let i = 0; i < 3; i++) {
                assert.equal((await ctx.lock.recordFailure('totp@example.test', 'example.test', 5)).locked, false);
            }
            assert.notEqual((await ctx.check(device + ':1', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_LOCK);
            assert.equal((await ctx.check(device + ':1', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_LOCK);
        });
    }
});

test('a valid code clears the count only when the login is complete', async t => {
    const ctx = setup(t);
    await ctx.check('a:1', ctx.wrongCode);
    ctx.complete = false;
    assert.equal((await ctx.check('a:1', ctx.code)).status, statuses.STATUS_OK);
    assert.equal(ctx.attempts, 1);
    ctx.complete = true;
    assert.equal((await ctx.check('a:1', ctx.code)).status, statuses.STATUS_OK);
    assert.equal(ctx.attempts, 0);
});

test('a passcode limit of 0 never locks', async t => {
    const ctx = setup(t);
    for (let i = 0; i < 9; i++) {
        assert.equal((await ctx.lock.recordFailure('totp@example.test', 'example.test', 0)).locked, false);
    }
});

test('secrets are stored encrypted: a new one at registration, an old plain one at its next valid code', async t => {
    const ctx = setup(t);
    await ctx.check('new:1', secret);
    assert.match(ctx.storedSecret('new'), /^enc:/);
    assert.equal((await ctx.check('new:2', ctx.code)).status, statuses.STATUS_OK);
    assert.equal(ctx.storedSecret('a'), secret);
    assert.equal((await ctx.check('a:1', ctx.code)).status, statuses.STATUS_OK);
    assert.match(ctx.storedSecret('a'), /^enc:/);
    assert.equal((await ctx.check('a:2', ctx.code)).status, statuses.STATUS_OK);
});

test('the configured TOTP failure limit determines when the account locks', async t => {
    const ctx = setup(t, 3);
    assert.equal((await ctx.check('a:1', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_NOT_MATCH);
    assert.equal((await ctx.check('b:1', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_NOT_MATCH);
    assert.equal((await ctx.check('a:2', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_LOCK);
    assert.equal(ctx.attempts, 3);
});

test('raising the failure limit does not unlock an existing lock', async t => {
    const ctx = setup(t);
    for (let attempt = 0; attempt < 5; attempt++) await ctx.check('a:1', ctx.wrongCode);
    ctx.limit = 7;
    assert.equal((await ctx.check('b:1', ctx.code)).status, statuses.STATUS_PASSWORD_LOCK);
    assert.equal(ctx.attempts, 5);
});

test('lowering the failure limit applies to the next failed check', async t => {
    const ctx = setup(t, 9);
    for (let attempt = 0; attempt < 2; attempt++) await ctx.check('a:1', ctx.wrongCode);
    ctx.limit = 1;
    assert.equal((await ctx.check('a:2', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_LOCK);
});

test('invalid TOTP failure limits fall back to five', async t => {
    const ctx = setup(t, 0);
    for (let attempt = 0; attempt < 4; attempt++) {
        assert.equal((await ctx.check('a:1', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_NOT_MATCH);
    }
    assert.equal((await ctx.check('a:2', ctx.wrongCode)).status, statuses.STATUS_PASSWORD_LOCK);
});
