"use strict";

const Common = require('./common.js');
const { Op } = require('sequelize');

const maxAttempts = 5;
const message = "You have incorrectly typed your OTP code too many times. Please contact your administrator.";

function clearLock(email, domain, transaction) {
    return Common.db.User.update({ totpattempts: 0 }, {
        where: { email, orgdomain: domain, totpattempts: { [Op.gte]: maxAttempts } },
        transaction
    });
}

module.exports = { maxAttempts, message, clearLock };
