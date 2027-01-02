"use strict";

/**
 * TOTP secrets in activations.otp_token are encrypted with Common.enc ("enc:..."). '' = no authenticator registered yet.
 * Rows of earlier versions hold the plain secret until the upgrade (or the next valid code) encrypts them.
 */
const Common = require('./common.js');

const PREFIX = 'enc:';

const isEncrypted = stored => String(stored || '').startsWith(PREFIX);

/** @returns {string} value for activations.otp_token */
function encryptSecret(secret) {
    if (!Common.encKey) {
        throw new Error('No encryption key');
    }
    return Common.enc(secret);
}

/** @returns {string} the plain secret of a stored value (encrypted or an old plain one) */
function decryptSecret(stored) {
    return isEncrypted(stored) ? Common.dec(stored) : stored;
}

/** The upgrade starts while common.js is still loading its key and its connection (the upgrade's own has no models). */
async function waitForCommon(timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (!(Common.encKey && Common.db && Common.db.Activation)) {
        if (Date.now() > end) {
            throw new Error('Management did not load: TOTP secrets were not encrypted');
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

/**
 * Upgrade step: encrypt every plain secret.
 * @returns {Promise<number>} how many rows were encrypted
 */
async function encryptStoredSecrets(timeoutMs = 30000) {
    await waitForCommon(timeoutMs);
    const db = Common.db;
    const rows = (await db.Activation.findAll({ attributes: ['activationkey', 'otp_token'] }))
        .filter(row => row.otp_token && !isEncrypted(row.otp_token));
    let count = 0;
    for (const row of rows) {
        // the old value in the condition: a registration that changed meanwhile is left alone
        const [changed] = await db.Activation.update({ otp_token: encryptSecret(row.otp_token) }, {
            where: { activationkey: row.activationkey, otp_token: row.otp_token }
        });
        count += changed;
    }
    return count;
}

module.exports = { isEncrypted, encryptSecret, decryptSecret, encryptStoredSecrets };
