"use strict";

/*
 * @author Ori Sharon In this class activate / deactive required profiles
 */

var Common = require('../common.js');
var logger = Common.getLogger(__filename);
var sessionModule = require('../session.js');
var Session = sessionModule.Session;
var setting = require('../settings.js');
var async = require('async');
var eventLog = require('../eventLog.js');
var EV_CONST = eventLog.EV_CONST;

function loadAdminParamsFromSession(req, res, callback) {
    setting.loadAdminParamsFromSession(req, res, callback);
}

function activateProfiles(req, res, next) {
    // https://login.nubosoftware.com/activateProfiles?session=[]&email[]&email=[]..
    res.contentType = 'json';
    var status = 1;
    var msg = "";

    var email = req.params.email;
    if (!email || email == "") {
        logger.info("activateProfiles. Invalid email");
        status = 0;
        msg = "";
    }

    var activate = req.params.activate;
    if (!activate || activate == "") {
        logger.info("activateProfiles. Invalid activate param");
        status = 0;
        msg = "Invalid parameters";
    } else if (activate != 'Y' && activate != 'N') {
        logger.info("activateProfiles. Activate should send Y / N variable");
        status = 0;
        msg = "Invalid parameters";
    }

    if (status != 1) {
        res.send({
            status : status,
            message : msg
        });
        return;
    }

    if (!Array.isArray(email)) {
        email = [email];
    }

    loadAdminParamsFromSession(req, res, function(err, login) {

        if (!setting.getDebugMode()) {
            if (err) {
                res.send({
                    status : '0',
                    message : err
                });
                return;
            }

            var domain = login.loginParams.mainDomain;
        } else {
            var domain = "nubosoftware.com";
        }

        async.each(email, function(email, callback) {
            checkIfProfileIsInDB(res, email, activate, domain, function(err, status) {
                if (err) {
                    callback(err);
                } else {
                    eventLog.logAdminEvent(login,
                        activate == 'Y' ? EV_CONST.EV_ACTIVATE_PROFILE : EV_CONST.EV_DEACTIVATE_PROFILE,
                        email, domain,
                        `${activate == 'Y' ? 'Activated' : 'Deactivated'} user ${email}`, EV_CONST.INFO);
                    callback(null);
                }
            });
        }, function(err) {

            // if one of the profiles is missing in database, then return an
            // error
            if (err) {
                var jsonErr = JSON.stringify({
                    status : "0",
                    message : "err: " + err,
                });
                res.end(jsonErr);
                return;
            } else {
                if (activate == 'Y') {
                    msg = "activate profiles succeeded";
                } else {
                    msg = "deactivate profiles succeeded";
                }

                var json = JSON.stringify({
                    status : "1",
                    message : msg,
                });
                res.end(json);
                return;
            }
        });
    });
}

function checkIfProfileIsInDB(res, email, activate, domain, callback) {
    var errormsg = "";

    // before activate profile, check if he's found in database
    Common.db.User.findAll({
        attributes : ['email'],
        where : {
            email : email,
            orgdomain : domain
        },
    }).complete(function(err, obj) {

        if (!!err) {
            errormsg = 'Error on get profile: ' + err;
            callback(errormsg, 0);
            return;

        } else if (!obj || obj == "") {
            errormsg = "cannot find profiles";
            callback(errormsg, 0);
            return;

        } else {
            activateProfilesToDB(res, email, domain, activate, function(err, status) {
                if (err) {
                    callback(err);
                    return;
                }
                callback(null);
                return;
            });
        }
    });

}

function activateProfilesToDB(res, email, domain, activate, callback) {

    // activate specific profile
    if (activate == 'Y') {

        Common.db.User.update({
            isactive : 1
        }, {
            where : {
                email : email
            }
        }).then(function() {
            callback(null, 1);

        }).catch(function(err) {
            var errormsg = 'Error on activate profile: ' + err;
            callback(errormsg, 0);
            return;
        });

        // deactivate specific profile
    } else if (activate == 'N') {
        // disable user and set his subscription_id to EWS to -1
        Common.db.User.update({
            isactive : 0,
            subscriptionid : '-1',
            subscriptionupdatedate : new Date()
        }, {
            where : {
                email : email
            }
        }).then(function() {
            require('../entraSsoHook.js').notify('onUserDisabled', email, 'user-disabled');
            return suspendUserSessions(email);
        }).then(function() {
            callback(null, 1);
        }).catch(function(err) {
            var errormsg = 'Error on deactivate profile: ' + err;
            callback(errormsg, 0);
            return;
        });

    }

}

/** End a disabled user's running sessions (the cleaner closes what is on the suspend list). */
function suspendUserSessions(email) {
    return new Promise((resolve, reject) => {
        Common.redisClient.smembers('usersess_' + email, (err, sessions) => {
            if (err) {
                return reject(new Error('cant get sessions: ' + err));
            }
            async.each(sessions || [], (sessionID, cb) => Common.redisClient.zadd('suspend_sessions', 0, sessionID, err => cb(err)),
                err => err ? reject(new Error('cant add session to suspend list: ' + err)) : resolve());
        });
    });
}

var ActivateProfiles = {
    get : activateProfiles,
    suspendUserSessions
};

module.exports = ActivateProfiles;
