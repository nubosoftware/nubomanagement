"use strict";

const assert = require('node:assert/strict');
const { test } = require('node:test');

function setup(t, rows) {
    const common = { encSecret: text => { if (!common.installationKey) throw new Error('No encryption key'); return `enc:${text}:iv`; }, decSecret: text => text.split(':')[1] };
    t.mock.module('../src/common.js', { defaultExport: common });
    delete require.cache[require.resolve('../src/otpSecret.js')];
    const db = {
        Activation: {
            findAll: async () => rows.map(r => ({ ...r })),
            async update(values, { where }) {
                const row = rows.find(r => r.activationkey === where.activationkey && r.otp_token === where.otp_token);
                if (row) Object.assign(row, values);
                return [row ? 1 : 0];
            }
        }
    };
    return { common, db, otpSecret: require('../src/otpSecret.js') };
}

test('the upgrade encrypts plain secrets once, and waits until management has loaded', async t => {
    const rows = [{ activationkey: 'a', otp_token: 'PLAIN' }, { activationkey: 'b', otp_token: '' },
        { activationkey: 'c', otp_token: null }, { activationkey: 'd', otp_token: 'enc:DONE:iv' }];
    const { common, db, otpSecret } = setup(t, rows);
    const run = otpSecret.encryptStoredSecrets(5000);
    common.db = {};                     // the connection exists before its models do
    setTimeout(() => { common.installationKey = 'k'; common.db = db; }, 150);
    assert.equal(await run, 1);
    assert.deepEqual(rows.map(r => r.otp_token), ['enc:PLAIN:iv', '', null, 'enc:DONE:iv']);
    assert.equal(otpSecret.decryptSecret(rows[0].otp_token), 'PLAIN');
    assert.equal(await otpSecret.encryptStoredSecrets(), 0);
});

test('without a key nothing is written', async t => {
    const rows = [{ activationkey: 'a', otp_token: 'PLAIN' }];
    const { common, db, otpSecret } = setup(t, rows);
    common.db = db;
    await assert.rejects(otpSecret.encryptStoredSecrets(200), /did not load/);
    assert.throws(() => otpSecret.encryptSecret('PLAIN'), /No encryption key/);
    assert.equal(rows[0].otp_token, 'PLAIN');
});
