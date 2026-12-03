"use strict";

var Common = require('../common.js');
var logger = Common.getLogger(__filename);
var sessionModule = require('../session.js');
var Session = sessionModule.Session;
var setting = require('../settings.js');
var util = require('util');
var eventLog = require('../eventLog.js');
var EV_CONST = eventLog.EV_CONST;

function loadAdminParamsFromSession(req, res, callback) {
    setting.loadAdminParamsFromSession(req, res, callback);
}


async function addDevice(req,res) {
    try {
        let adminLogin = req.nubodata.adminLogin;
        if (!adminLogin) {
            res.writeHead(403, {
                "Content-Type": "text/plain"
            });
            res.end("403 Forbidden\n");
            return;
        }
        const maindomain = adminLogin.loginParams.mainDomain;
        let email = req.params.email;
        if (!email) {
            throw new Error("Invalid email");
        }
        let imei = req.params.imei;
        if (!imei) {
            throw new Error("Invalid IMEI");
        }
        let devicename = req.params.devicename;
        if (!devicename) {
            throw new Error("Invalid device name");
        }
        let userDevice = await Common.db.UserDevices.findOne({
            attributes : ['email'],
            where : {
                email : email,
                imei : imei
            },
        });
        if (userDevice) {
            throw new Error("Device already exist");
        }
        userDevice = await Common.db.UserDevices.create({
            imei,
            email,
            devicename,
            active: 1,
            maindomain: maindomain,
            inserttime: new Date()
        });
        res.send({
            status : Common.STATUS_OK,
            message : "Request was fulfilled",
            device: userDevice
        });

    } catch (err) {
        logger.error(`addDevice. Error: ${err} `,err);
        res.send({
            status : Common.STATUS_ERROR,
            message : `${err}`
        });
        return;
    }
}

async function deleteDevice(req,res) {
    try {
        let adminLogin = req.nubodata.adminLogin;
        if (!adminLogin) {
            res.writeHead(403, {
                "Content-Type": "text/plain"
            });
            res.end("403 Forbidden\n");
            return;
        }
        const maindomain = adminLogin.loginParams.mainDomain;
        let email = req.params.email;
        if (!email) {
            throw new Error("Invalid email");
        }
        let imei = req.params.imei;
        if (!imei) {
            throw new Error("Invalid IMEI");
        }

        logger.info(`Delete device: ${email}`);

        await Common.db.UserDevices.destroy({
            where : {
                imei,
                email,
                maindomain
            }
        });

        // Remove the matching activation row so the deleted device stops receiving push
        // notifications. activations.deviceid === user_devices.imei, scoped by account
        // (email) and domain (mirrors the UserDevices.destroy above).
        await Common.db.Activation.destroy({
            where : {
                deviceid: imei,
                email,
                maindomain
            }
        });

        require('../entraSsoHook.js').notify('onDeviceDeleted', email, imei, 'device-deleted');

        eventLog.logAdminEvent(adminLogin, EV_CONST.EV_DELETE_DEVICE, email, maindomain,
            `Deleted device ${imei} of user ${email}`, EV_CONST.WARN);

        res.send({
            status : Common.STATUS_OK,
            message : "Request was fulfilled"
        });

    } catch (err) {
        logger.error(`deleteDevice. Error: ${err} `,err);
        res.send({
            status : Common.STATUS_ERROR,
            message : `${err}`
        });
        return;
    }
}

function activateDevice(req, res, next) {
    // https://login.nubosoftware.com/activateProfiles?session=[]&email[]&email=[]..
    res.contentType = 'json';
    var status = 1;
    var msg = "";

    var email = req.params.email;
    if (!email || email == "") {
        logger.info("activateDevice. Invalid email");
        status = 0;
        msg = "Invalid parameters";
    }

    var imei = req.params.imei;
    if (!imei || imei == "") {
        logger.info("activateDevice. Invalid IMEI");
        status = 0;
        msg = "Invalid parameters";
    }

    var activate = req.params.activate;
    if (!activate || activate == "") {
        logger.info("activateDevice. Invalid activate param");
        status = 0;
        msg = "Invalid parameters";
    } else if (activate != 'Y' && activate != 'N') {
        logger.info("activateDevice. Activate should send Y / N variable");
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

    loadAdminParamsFromSession(req, res, function(err, login) {

        if (!setting.getDebugMode()) {
            if (err) {
                res.send({
                    status : '0',
                    message : err
                });
                return;
            }
        }

        var adminEmail = (login && typeof login.getEmail === 'function') ? login.getEmail() : null;
        var maindomain = (login && login.loginParams) ? login.loginParams.mainDomain : null;
        checkIfDeviceIsInDB(res, email, imei, activate, adminEmail, maindomain);

    });
}

function checkIfDeviceIsInDB(res, email, imei, activate, adminEmail, maindomain) {

    // before activate profile, check if he's found in database
    Common.db.UserDevices.findAll({
        attributes : ['email'],
        where : {
            email : email,
            imei : imei
        },
    }).complete(function(err, results) {

        if (!!err) {
            logger.info(err);
            res.send({
                status : '0',
                message : "Internal error"
            });
            return;

        } else if (!results || results == "") {
            logger.info("No device found");
            res.send({
                status : '0',
                message : "Invalid parameters"
            });
            return;

        } else {
            activateDeviceToDB(res, email, imei, activate, adminEmail, maindomain);
        }
    });

}

function activateDeviceToDB(res, email, imei, activate, adminEmail, maindomain) {
    var msg = "";

    // activate the required device
    if (activate == 'Y') {

        Common.db.UserDevices.update({
            active : '1'
        }, {
            where : {
                email : email,
                imei : imei
            }
        }).then(function() {
            eventLog.logAdminEvent(adminEmail, EV_CONST.EV_ACTIVATE_DEVICE, email, maindomain,
                `Enabled device ${imei} of user ${email}`, EV_CONST.INFO);
            res.send({
                status : '1',
                message : "activated device successfully"
            });
            return;
        }).catch(function(err) {
            logger.info(err);
            res.send({
                status : '0',
                message : "Internal error"
            });
            return;
        });

        // deactivate the required device
    } else if (activate == 'N') {

        Common.db.UserDevices.update({
            active : '0'
        }, {
            where : {
                email : email,
                imei : imei
            }
        }).then(function() {
             require('../entraSsoHook.js').notify('onDeviceDeleted', email, imei, 'device-disabled');
             addUserDeviceToSuspendList(email, imei);
             eventLog.logAdminEvent(adminEmail, EV_CONST.EV_DEACTIVATE_DEVICE, email, maindomain,
                `Disabled device ${imei} of user ${email}`, EV_CONST.WARN);
             res.send({
                status : '0',
                message : "deactivated device successfully"
            });
            return;
        }).catch(function(err) {
            logger.info(err);
            res.send({
                status : '0',
                message : "Internal error"
            });
            return;
        });
    }

    /*
     if (activate == 'Y') {
     msg = "activated device successfully";
     } else {
     msg = "deactivated device successfully";
     }
     res.send({
     status : '1',
     message : msg
     });
     return;
     */
}

function addUserDeviceToSuspendList(email, imei) {

    // add the user device to suspend list
    Common.redisClient.smembers('usersess_' + email, function(err, replies) {
        if (err) {
            var errormsg = 'cant get sessions: ' + err;
            logger.info(errormsg);
            return;
        }
        if (!replies || replies == "") {
            var errormsg = 'sessions is null or empty: ' + err;
            logger.info(errormsg);
            return;
        }

        // get all active sessions of the user
        replies.forEach(function(row) {

            // get loginToken from session
            Common.redisClient.hget("sess_" + row, "loginToken", function(err, result) {
                if (err) {
                    var msg = "Cannot get HGET sess_" + row + " loginToken";
                    logger.info(msg);
                }

                // get deviceID from loginToken
                Common.redisClient.hget("login_" + result, "deviceID", function(err, result) {
                    if (err) {
                        var msg = "Cannot get HGET login_" + row + " deviceID";
                        logger.info(msg);
                    }

                    // if true, add the required deviceID to suspend list
                    if (result === imei) {
                        Common.redisClient.zadd('suspend_sessions', 0, row, function(err) {
                            if (err) {
                                var errormsg = 'cant add session to suspend list: ' + err;
                                logger.info(errormsg);
                            }
                        });
                    }
                });
            });
        });

    });
    // Common.redisClient.get
}

var ActivateDevice = {
    get : activateDevice,
    addDevice,
    deleteDevice
};

module.exports = ActivateDevice;
