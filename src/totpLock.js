"use strict";

/**
 * Login lock of an end user: one count of failed attempts across the passcode, SMS codes and authenticator codes, on
 * all of the user's devices and login tokens. Stored in users.totpattempts / users.totplocked (named after the
 * authenticator lock they were added for). Each factor keeps its limit and compares it with the common count:
 * maxLoginAttempts (default 3, 0 = never) for the passcode, totpMaxFailures (default 5) for codes. Set both to the same
 * number for a single threshold. Only a complete login clears the count.
 */
const Common = require('./common.js');

const defaultMaxFailures = 5;
const defaultMaxPasscodeFailures = 3;
const message = "You have entered a wrong passcode or code too many times. Please contact your administrator.";

function getMaxFailures() {
    const value = Common.totpMaxFailures;
    return Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : defaultMaxFailures;
}

function getMaxPasscodeFailures() {
    const value = Common.maxLoginAttempts;
    return value === undefined || value === null ? defaultMaxPasscodeFailures : Number(value);
}

/**
 * Count one failure on a users row that is locked FOR UPDATE by the transaction.
 * @returns {Promise<{locked: boolean, newlyLocked: boolean}>}
 */
async function countFailure(user, limit, transaction) {
    if (user.totplocked) {
        return { locked: true, newlyLocked: false };
    }
    const attempts = user.totpattempts + 1;
    const locked = limit > 0 && attempts >= limit;
    await user.update({ totpattempts: attempts, totplocked: locked }, { transaction });
    return { locked, newlyLocked: locked };
}

function recordFailure(email, domain, limit) {
    return Common.sequelize.transaction(async transaction => {
        const user = await Common.db.User.findOne({
            attributes: ['email', 'totpattempts', 'totplocked'],
            where: { email, orgdomain: domain },
            transaction,
            lock: transaction.LOCK.UPDATE
        });
        if (!user) {
            throw new Error("Cannot find user");
        }
        return countFailure(user, limit, transaction);
    });
}

async function isLocked(email, domain) {
    const user = await Common.db.User.findOne({
        attributes: ['email', 'totplocked'],
        where: { email, orgdomain: domain }
    });
    return !!(user && user.totplocked);
}

/** After a complete login. An existing lock stays. */
function clearFailures(email, domain) {
    return Common.db.User.update({ totpattempts: 0 }, {
        where: { email, orgdomain: domain, totplocked: false }
    });
}

function clearLock(email, domain, transaction) {
    return Common.db.User.update({ totpattempts: 0, totplocked: false }, {
        where: { email, orgdomain: domain, totplocked: true },
        transaction
    });
}

module.exports = { getMaxFailures, getMaxPasscodeFailures, message, countFailure, recordFailure, isLocked, clearFailures, clearLock };
