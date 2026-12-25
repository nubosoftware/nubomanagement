"use strict";

/*
 * @author Ori Sharon In this class we delete the required profiles
 */

var Common = require('../common.js');
var logger = Common.getLogger(__filename);
var async = require('async');
const { needsImageRebuild } = require('../appTypes.js');


// first call goes to here
function deleteApp(req, res, domain) {
    // http://login.nubosoftware.com/deleteApk?session=[]&packagename=[]
    res.contentType = 'json';
    var status = 1;
    var msg = "";

    var packageName = req.params.packageName;
    if (!packageName || packageName == "") {
        logger.info("deleteApk. Invalid packageName");
        status = 0;
        msg = "Invalid parameters";
    }
    let rebuildImage;
    if (typeof req.params.rebuildImage == 'boolean') {
        logger.info(`Rebuild image flag: ${req.params.rebuildImage}`);
        rebuildImage = req.params.rebuildImage;
    } else {
        rebuildImage = true;
    }

    if (status != 1) {
        res.send({
            status : status,
            message : msg
        });
        return;
    }

        deleteAppDetailsFromDB(res, packageName, domain,rebuildImage);
}


function deleteAppFromDB(packagename, domain,rebuildImage, cb) {
    var status;
    var msg;
    let appType;

    // this call (async) is to perform this in a synchronic way
    async.series([
    // get user apps details
    function(callback) {

        Common.db.UserApps.findAll({
            attributes : [ 'packagename' ],
            where : {
                packagename : packagename,
                maindomain : domain
            },
        }).complete(function(err, results) {

            if (!!err) {
                status = 0;
                console.log("err:: " + err);
                msg = 'Error on get user apps details: ' + err;
                callback(msg);
                return;

                // goes here if we don't find user app in the database
            } else if (!results || results == "") {
                status = 1;
                callback(null);
                return;

            } else {
                logger.info(`deleteAppFromDB. Found ${results.length} records in UserApps`);
                status = 2;
                callback(null);
                return;
            }
        });
    },

    function(callback) {

        if (status != 1) {
            callback(msg);
            return;
        }

        Common.db.GroupApps.findAll({
            attributes : [ 'packagename' ],
            where : {
                packagename : packagename,
                maindomain : domain
            },
        }).complete(function(err, results) {

            if (!!err) {
                status = 0;
                console.log("err:: " + err);
                msg = 'Error on get group apps details: ' + err;
                callback(msg);
                return;

                // goes here if we don't find this profile in the database
            } else if (!results || results == "") {
                status = 1;
                callback(null);
                return;

            } else {
                logger.info(`deleteAppFromDB. Found ${results.length} records in GroupApps`);
                status = 2;
                callback(null);
                return;
            }
        });

    }, function(callback) {

        if (status != 1) {
            if (!rebuildImage) {
                callback(msg);
                return;
            }
            // still assigned: the app stays, but the image step below runs and needs its type
            Common.db.Apps.findAll({
                attributes : [ 'apptype' ],
                where : {
                    packagename : packagename,
                    maindomain : domain
                },
            }).complete(function(err, results) {
                if (err) {
                    logger.error(`deleteAppFromDB. Cannot read the type of ${packagename}: ${err}`);
                } else if (results.length > 0) {
                    appType = results[0].apptype;
                }
                callback(msg);
            });
            return;
        }

        Common.db.Apps.findAll({
            attributes : [ 'packagename', 'apptype' ],
            where : {
                packagename : packagename,
                maindomain : domain
            },
        }).complete(function(err, results) {

            if (!!err) {
                status = 0;
                console.log("err:: " + err);
                msg = 'Error on get app details: ' + err;
                callback(msg);
                return;

                // goes here if we don't find this app in the database
            } else if (!results || results == "") {
                logger.info(`deleteAPKFromDB. App ${packagename} not found in the database`);
                status = 2;
                callback(null);
                return;

            } else {
                appType = results[0].apptype;
                Common.db.Apps.destroy({
                    where : {
                        packagename : packagename,
                        maindomain : domain
                    }
                }).then(function() {
                    status = 1;
                    callback(null);
                    return;

                }).catch(function(err) {
                    status = 0;
                    logger.info("deleteApk, can't delete an app:: " + err);
                    callback(err);
                    return;
                });
            }
        });
    }, function(callback) {
        // delete the app from image.
        // avialble only in mobile and docker. A web app is not in the image
        if (Common.isMobile() && rebuildImage && needsImageRebuild(appType)) {
            Common.getMobile().appMgmt.deleteAppFromDomain(domain,packagename).then(() => {
                callback(null);
            }).catch(err => {
                logger.error(`deleteAppFromDomain error`,err);
                callback(err);
            });
        } else {
            callback(null);
        }

    } ], function(err, results) {
        cb(err,status);
    });
}

function deleteAppDetailsFromDB(res, packagename, domain,rebuildImage) {

    var status;
    var msg;

    deleteAppFromDB(packagename, domain,rebuildImage, (err,status) => {
        if (err) {
            res.send({
                status : '0',
                message : err
            });
            return;
        }

        if (status == 1) {
            res.send({
                status : '1',
                message : 'app deleted successfully'
            });
            return;
        } else {
            res.send({
                status : '2',
                message : 'app is assigned to user/groups or app is not exists'
            });
            return;
        }
    });
}

var DeleteApk = {
    get : deleteApp,
    deleteAppFromDB: deleteAppFromDB
};

module.exports = DeleteApk;
