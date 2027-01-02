"use strict";

/**
 * What a request with a valid admin console token must still pass on every call: the IP allowlist, and an account that
 * is enabled and still an administrator. Disabling an admin therefore ends their open console at once.
 */
const Common = require('./common.js');
const logger = Common.getLogger(__filename);
const allowlist = require('./adminIpAllowlist.js');
const { getClientIp } = require('./clientIp.js');

/**
 * @param {object} req
 * @param {object} login - a loaded admin console Login
 * @returns {Promise<string|null>} why the request is refused, null when it may go on
 */
async function checkAdminRequest(req, login) {
    const email = login.getEmail();
    if (!(await allowlist.isAllowed(req))) {
        allowlist.logBlocked(req, email, login.getMainDomain());
        return allowlist.DENIED_MESSAGE;
    }
    const user = await Common.db.User.findOne({ attributes: ['isactive', 'isadmin', 'orgdomain'], where: { email } });
    if (user && Number(user.isactive) === 1 && Number(user.isadmin) === 1) {
        return null;
    }
    // Deleting the token first makes this the only request that logs the event.
    const deleted = await new Promise(resolve => login.delete((err, count) => resolve(err ? 0 : count)));
    if (deleted) {
        const eventLog = require('./eventLog.js');
        const reason = !user ? 'the account was deleted' : Number(user.isactive) !== 1 ? 'the account is disabled'
            : 'the account is no longer an administrator';
        logger.info(`Admin console session of ${email} ended: ${reason}`);
        eventLog.createEvent(eventLog.EV_CONST.EV_LOGOUT, email, (user && user.orgdomain) || login.getMainDomain(),
            `Admin console session ended, ${reason}`, eventLog.EV_CONST.WARN, null, null, getClientIp(req)).catch(() => {});
    }
    return 'Admin account is disabled';
}

/**
 * Record a login attempt on a disabled admin account (nothing is logged for an unknown address).
 * @returns {Promise<boolean>} true when email is a disabled admin account
 */
async function logDisabledAdminLogin(email, req) {
    try {
        const user = email && await Common.db.User.findOne({ attributes: ['email', 'isactive', 'isadmin', 'orgdomain'], where: { email } });
        if (user && Number(user.isadmin) === 1 && Number(user.isactive) !== 1) {
            const eventLog = require('./eventLog.js');
            await eventLog.createEvent(eventLog.EV_CONST.EV_LOGIN_FAILED, user.email, user.orgdomain,
                `Admin login refused, the account is disabled, device: ${(req.params && req.params.deviceName) || 'Web Browser'}`,
                eventLog.EV_CONST.WARN, null, null, getClientIp(req));
            return true;
        }
    } catch (err) {
        logger.error(`logDisabledAdminLogin: ${err}`);
    }
    return false;
}

module.exports = { checkAdminRequest, logDisabledAdminLogin };
