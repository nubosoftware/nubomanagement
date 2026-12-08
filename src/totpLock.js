"use strict";

const Common = require('./common.js');

const defaultMaxFailures = 5;
const message = "You have incorrectly typed your OTP code too many times. Please contact your administrator.";

function getMaxFailures() {
    const value = Common.totpMaxFailures;
    return Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : defaultMaxFailures;
}

function clearLock(email, domain, transaction) {
    return Common.db.User.update({ totpattempts: 0, totplocked: false }, {
        where: { email, orgdomain: domain, totplocked: true },
        transaction
    });
}

module.exports = { getMaxFailures, message, clearLock };
