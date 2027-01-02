"use strict"

var http = require('./http.js');
var Common = require('./common.js');
var crypto = require('crypto');
var async = require('async');
var Login = require('./login.js');
var ThreadedLogger = require('./ThreadedLogger.js');
var url = require('url');
var path = require('path');
const otpNubo = require('./otpNubo');
const totpLock = require('./totpLock.js');
const eventLog = require('./eventLog.js');
const { getClientIp } = require('./clientIp.js');
const checkPasscode = require('./checkPasscode.js');





async function checkOtpAuth(req, res) {
    const logger = new ThreadedLogger(Common.getLogger(__filename));
    const loginToken = req.params.loginToken;
    const OTPCode = req.params.OTPCode;

    const response = {
        status: Common.STATUS_ERROR,
        message: 'Internal error'
    };

    try {
        // Get login object
        const login = await new Promise((resolve, reject) => {
            new Login(loginToken, (err, loginObj) => {
                if (err) reject(err);
                if (!loginObj) {
                    response.status = Common.STATUS_EXPIRED_LOGIN_TOKEN;
                    response.message = "Invalid loginToken";
                    reject("Invalid login token");
                }
                resolve(loginObj);
            });
        });

        logger.user(login.getEmail());
        logger.device(login.getDeviceID());

        let isValidOtp = true;
        let newlyLocked = false;
        // Check OTP code
        const otpProvider = getOTPProvider();
        // our own SMS and authenticator codes; both count failures and lock in totpLock.js
        const nativeOtp = otpProvider === otpNubo;
        await new Promise((resolve, reject) => {
            otpProvider.checkUserOtpCode(login, OTPCode, logger, (err, message, status, lockedNow) => {
                if (err) return reject(err);
                newlyLocked = nativeOtp && lockedNow;
                if (message) {
                    response.message = message;
                    response.status = status;
                    isValidOtp = false;
                    resolve();
                } else {
                    response.status = Common.STATUS_OK;
                    response.message = 'OTP password ok';
                    resolve();
                }
            }, Common);
        });

        if (!nativeOtp) {
            // external provider: count its refusals when otpLockDevice is on
            if (isValidOtp) {
                if (login.checkValidLogin()) {
                    await totpLock.clearFailures(login.getEmail(), login.getMainDomain());
                }
            } else if (Common.otpLockDevice === true) {
                const result = await totpLock.recordFailure(login.getEmail(), login.getMainDomain(), totpLock.getMaxFailures());
                if (result.locked) {
                    response.status = Common.STATUS_PASSWORD_LOCK;
                    response.message = totpLock.message;
                    newlyLocked = result.newlyLocked;
                }
            }
        }

        if (newlyLocked || response.status === Common.STATUS_PASSWORD_NOT_MATCH || response.status === Common.STATUS_OTP_MAX_TRIES) {
            const EV_CONST = eventLog.EV_CONST;
            eventLog.createEvent(newlyLocked ? EV_CONST.EV_ACCOUNT_LOCKED : EV_CONST.EV_LOGIN_FAILED, login.getEmail(), login.getMainDomain(),
                `${newlyLocked ? 'Account locked due to excessive failed login attempts' : 'Failed login attempt'} (OTP code), device: ${login.getDeviceID()}`,
                newlyLocked ? EV_CONST.ERR : EV_CONST.WARN, null, null, getClientIp(req)).catch(() => {});
        }

        // Handle login attempts
        if (response.status === Common.STATUS_PASSWORD_LOCK) {
            // Keep the lock response even if token cleanup or notification fails.
            await new Promise((resolve, reject) => {
                Common.redisClient.del('login_' + loginToken, err => err ? reject(err) : resolve());
            }).catch(err => logger.error("Could not delete locked login: " + err));

            if (newlyLocked) {
                try {
                    response.deviceapprovaltype = await checkPasscode.findUserSendLockNotification(
                        login.getEmail(), login.getDeviceID(), login.getActivationKey(), req
                    );
                } catch (err) {
                    logger.error("Could not send lock notification: " + err);
                }
            }
            if (response.deviceapprovaltype == null) {
                const org = await Common.db.Orgs.findOne({
                    attributes: ['deviceapprovaltype'],
                    where: { maindomain: login.getMainDomain() }
                });
                response.deviceapprovaltype = org?.deviceapprovaltype ?? 0;
            }
        }

        // Log result and send response
        if (response.status != Common.STATUS_OK) {
            logger.info("checkOtpAuth: " + response.message, {mtype: "important"});
        } else {
            logger.info("checkOtpAuth: OTP code is valid.", {mtype: "important"});
        }
        res.send(response);

    } catch (err) {
        logger.error("checkOtpAuth: " + err, {mtype: "important"});
        res.send(response);
    }
}



function getOtpConf(logger, callback) {
    const otpProvider = getOTPProvider();
    if (otpProvider && otpProvider.getOtpConf) {
        otpProvider.getOtpConf(logger,callback);
    } else {
        //logger.error("getOtpConf is not supported!");
        callback("getOtpConf is not supported!");
    }
}


function getOTPProvider() {
    let otpProvider;
    if (Common.otpProvider) {
        let scriptFile;
        if (Common.otpProvider.startsWith('/')) {
            scriptFile = Common.otpProvider;
        } else {
            scriptFile = Common.path.join(Common.rootDir,Common.otpProvider);
        }
        otpProvider = require(scriptFile);
    } else {
        otpProvider = otpNubo;
    }
    if (Common.isEnterpriseEdition()) {
        let entOtp = Common.getEnterprise().passwordUtils.getOTPProvider();
        if (entOtp) {
            otpProvider = entOtp;
        }
    }
    return otpProvider;
}
function resendOtpCode(req, res, callback) {

    var logger = new ThreadedLogger(Common.getLogger(__filename));
    var loginToken = req.params.loginToken;

    var response = {
        status: Common.STATUS_ERROR,
        message: 'Internal error'
    };

    var login;

    async.series([
        function(callback) {
            new Login(loginToken, function(err, loginObj) {
                if (err) {
                    return callback(err);
                }

                if (!loginObj) {
                    response.status = Common.STATUS_EXPIRED_LOGIN_TOKEN;
                    response.message = "Invalid loginToken";
                    return callback("shouldn't get this error!!!");
                }

                login = loginObj;
                logger.user(login.getEmail());
                callback(null);
            });
        },
        function(callback) {
            login.setOtpCounter();
            login.save(callback);
        },
        function(callback) {
            let otpProvider = getOTPProvider();
            let func = otpProvider.sendUserOtpCode;
            func(login, logger, function(err,newStatus) {
                if (newStatus) {
                    response.status = newStatus;
                }
                callback(err);
            });
        }
    ], function(err) {
        if (err) {
            logger.error("resendOtpCode: " + err);
            res.send(response);
            return;
        }

        response.status = Common.STATUS_OK;
        response.message = 'OTP code sent';
        res.send(response);
    });
}


module.exports = {
    checkOtpAuth: checkOtpAuth,
    getOtpConf: getOtpConf,
    resendOtpCode: resendOtpCode,
    getOTPProvider
}
