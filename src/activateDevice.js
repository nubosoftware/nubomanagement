"use strict";
var Common = require('./common.js');
var logger = Common.getLogger(__filename);
var crypto = require('crypto');
var User = require('./user.js');
var eventLog = require('./eventLog.js');
var smsNotification = require('./SmsNotification.js');
var Notifications = require('./Notifications.js');
let locale = require('./locale.js').locale;
const Sequelize = require('sequelize');
const Op = Sequelize.Op;
const _ = require('underscore');
const util = require('util');

const { APIException, RedirectException } = require('./exceptions');
const commonUtils = require('./commonUtils.js');
const { isPortalDeviceId } = require('./portalDevice.js');

/**
 * Activate new device
 * Client call this handler to register new user/device and
 * obtain an activation key.
 * Usually after call to activae the new activation need to be approved
 * By confirm and email/sms or by an admin
 * @param {*} req
 * @param {*} res
 * @param {*} next
 * @returns
 */
async function activate(req, res) {
    var responseSent = false;
    try {

        // Read and validate input parameters
        // Microsoft Entra ID sign-in: the ID token is accepted only in a POST body, never in a URL.
        // Never log, store or echo the token.
        const entraIdToken = req.params.entraIdToken;
        const tokenInUrl = req.query && req.query.entraIdToken !== undefined;
        if (tokenInUrl || (entraIdToken !== undefined && req.method !== 'POST')) {
            throw new APIException("Invalid request", 1);
        }
        const useEntraToken = (entraIdToken !== undefined && entraIdToken !== '');
        if (useEntraToken && typeof entraIdToken !== 'string') {
            throw new APIException("Invalid request", 1);
        }
        let email = req.params.email;
        if (!email && !useEntraToken) {
            throw new APIException("Invalid email", 1);
        }
        var deviceid = req.params.deviceid;
        if (deviceid == undefined || deviceid.length < 2) {
            throw new APIException("Invalid device ID", 1);
        }

        var imsi = req.params.imsi;

        var clientIP = req.headers['x-client-ip'];
        checkDOS(clientIP);

        let entraIdentity = null;
        if (useEntraToken) {
            if (email) {
                logger.info("Activate: entraIdToken given, email parameter ignored");
            }
            // resolveActivationUser verifies the token and calls checkRedirection itself
            // (before the org/user lookup), so it is not called again below.
            entraIdentity = await resolveEntraUser(entraIdToken, clientIP);
            email = entraIdentity.email;
            req.params.email = email;
            req.params.entraSignIn = { tid: entraIdentity.tid, oid: entraIdentity.oid };
            delete req.params.entraIdToken; // do not hand the token to plugins
            logger.info(`Activate: Microsoft sign-in resolved user ${email}, tid: ${entraIdentity.tid}, oid: ${entraIdentity.oid}, ip: ${clientIP}`);
        } else {
            // check that we do not need to re-direct user to another data center
            await checkRedirection(email);
        }

        var deviceName = req.params.deviceName;
        if (deviceName == undefined || deviceName == '') {
            deviceName = "unknown";
        }

        var phoneNumber = entraIdentity ? "" : req.params.phoneNumber;
        if (phoneNumber == undefined) {
            phoneNumber = "";
        }
        if (phoneNumber !== "") {
            // check that the email field is valid
            let emailArr = email.split("@");
            let emailPart = emailArr[0];
            let phoneHashed = crypto.createHash('sha256').update(phoneNumber, 'utf-8').digest('hex').toLowerCase();
            if (phoneHashed !== emailPart) {
                logger.info(`Invalid phone hash. emailPart: ${emailPart}, phoneHashed: ${phoneHashed}, phoneNumber: ${phoneNumber}`);
                throw new APIException("Invalid phone has", 1);
            }
        }
        var first = undefined,
            last = undefined,
            title = undefined;
        // no sign-up with a Microsoft token: the user must already exist
        var alreadyUser = entraIdentity ? 'Y' : req.params.alreadyUser;
        if (alreadyUser != 'Y') {
            // if this is a signup process, validate that signup is enabled and read signup parameters
            if (Common.disableSignup) {
                throw new APIException("Cannot signup users", 1);
            }
            first = req.params.first;
            if (first == undefined || first.length < 1) {
                throw new APIException("Invalid first name", 1);
            }
            last = req.params.last;
            if (last == undefined || last.length < 1) {
                throw new APIException("Invalid last name", 1);
            }
            title = req.params.title;
            if (!title) {
                title = "NA";
            }
        } else {
            try {
                const details = await User.getUserDetailsPromise(email);
                first = details.firstName;
                last = details.lastName;
                title = details.jobTitle;
            } catch(err) {
                throw new APIException("Email not found",1);
            }
        }

        var deviceType = req.params.deviceType;
        if (deviceType == undefined || deviceType.length < 1)
            deviceType = 'Android';



        var regid = req.params.regid;
        if (regid == undefined || regid.length < 1) {
            regid = "none";
        }

        // PushKit VoIP token (iOS) - same <buildType>:<bundleId>:<hexToken> format
        // as regid but a different token value. Used to deliver incoming-call RING
        // events as VoIP pushes so CallKit can ring full-screen. May be empty for
        // older clients / non-iOS devices.
        var voipregid = req.params.voipregid;
        if (voipregid == undefined || voipregid.length < 1) {
            voipregid = "none";
        }

        let public_key = req.params.public_key;
        if (public_key) {
            // logger.info(`public_key: ${public_key}`);
        } else {
            // logger.info(`public_key is empty`);
            public_key = null;
        }

        // convert device name to human readble format (if avilable)
        let devNameResults = await Common.db.DeviceModelConvert.findAll({
            attributes: ['devicemodel'],
            where: {
                hardwaredesc: deviceName
            },
        });
        if (devNameResults && devNameResults != "") {
            deviceName = devNameResults[0].devicemodel;
        }

        // create activation key and email token
        var token = crypto.randomBytes(48).toString('hex');
        var emailtoken = crypto.randomBytes(48).toString('hex');

        //logger.info("token: " + token);

        // set creation date of the activation link
        var currentDate = new Date();

        // build expiration date 48 hours from creation date (make it settings later on)
        //logger.info('Activation Timeout Period:' + Common.activationTimeoutPeriod);
        var expirationDate = new Date();
        expirationDate.setHours(expirationDate.getHours() + Common.activationTimeoutPeriod);

        // logger.info('Activation expirationDate:' + expirationDate.getHours());
        var domainEmail;
        let userObj = await User.getUserObjPromise(email);

        if (userObj.orgdomain) {
            domainEmail = userObj.orgdomain;
        } else {
            domainEmail = email.substr(email.indexOf('@') + 1);
        }
        email = email.toLowerCase();
        domainEmail = domainEmail.toLowerCase();

        // load organization by domain
        let org = await Common.db.Orgs.findOne({
            attributes: ['allowdevicereg','notifieradmin', 'deviceapprovaltype'],
            where: {
                maindomain: domainEmail
            },
        });
        if (!org) {
            // this is a new domain
            org = {
                allowdevicereg: 1,
                notifieradmin: "",
                deviceapprovaltype: 0
            };
        }
        if (org.allowdevicereg != 1) {
            // if device registration is not allowed - check that such device exists
            let userDevice = await Common.db.UserDevices.findOne({
                attributes : ['email'],
                where : {
                    email : email,
                    imei : deviceid
                },
            });
            if (!userDevice) {
                throw new APIException("Device doesn't exist", Common.STATUS_DISABLE_USER_DEVICE);
            }
        }


        const activationObj = {
            activationkey: token,
            deviceid: deviceid,
            status: 0,
            email: email,
            firstname: first,
            lastname: last,
            jobtitle: title,
            emailtoken: emailtoken,
            pushregid: regid,
            voipregid: voipregid,
            firstlogin: 1,
            resetpasscode: 0,
            devicetype: deviceType,
            createdate: currentDate,
            expirationdate: expirationDate,
            maindomain: domainEmail,
            imsi: imsi,
            devicename: deviceName,
            public_key,
        };

        // run before activation trigger
        if (Common.pluginsEnabled) {
            const isValid = await require('./plugin').invokeTriggerWaitForResult('activation', 'before',activationObj,req.params);
            if (isValid === false) {
                logger.info('Activation failed by plugin');
                throw new APIException("Device doesn't exist", Common.STATUS_DISABLE_USER_DEVICE);
            }
        }

        // insert activationKey row to db
        await Common.db.Activation.create(activationObj);

        // mark all other activations for the same user and device as expired
        await Common.db.Activation.update({
            status: 2
        }, {
            where: {
                activationkey: {
                    [Op.ne]: token
                },
                email: email,
                deviceid: deviceid,
                devicetype: deviceType,
                maindomain: domainEmail
            }
        });

        // Create events in Eventlog
        createLogEvents(deviceid, email, domainEmail, first, last, regid, currentDate, deviceType, token, getClientIp(req), function (err) {
            if (err) {
                logger.info('createLogEvents error:' + err);
            }
        });

        // read paramters from organization (if available)
        let rows = await Common.db.Orgs.findAll({
            attributes: ['notifieradmin', 'deviceapprovaltype'],
            where: {
                maindomain: domainEmail
            },
        });
        let row;
        if (!rows || !rows[0]) {
            // default value if org not found in DB
            logger.info(`activateDevice. org not found in DB: ${domainEmail}`);
            row = {
                notifieradmin: "",
                deviceapprovaltype: 0
            }
        } else {
            row = rows[0];
        }
        if (!row.deviceapprovaltype) {
            logger.info(`row.deviceapprovaltype not found! row: ${row}`);
        } else {
            logger.info(`row.deviceapprovaltype: ${row.deviceapprovaltype}`);
        }
        var notifieradmin = row.notifieradmin != null ? row.notifieradmin : '';
        var deviceapprovaltype = row.deviceapprovaltype != null ? row.deviceapprovaltype : 0;
        logger.info(`activateDevice. deviceapprovaltype: ${deviceapprovaltype}, domainEmail: ${domainEmail}`);


        logger.log('info',`Added activation. user: ${email}, device: ${deviceid}`,{
            user: email,
            device: deviceid,
            mtype: "important"
        });


        // send result to the user
        let retObj = {
            status: 0,
            activationKey: token,
            deviceapprovaltype: deviceapprovaltype,
            message: "Activation link has been sent"
        };
        if (entraIdentity) {
            retObj.email = email;
        }
        if (Common.changeClientURL && Common.changeClientURL != "") {
            retObj.mgmtURL = Common.changeClientURL;
        }
        res.send(retObj);
        responseSent = true;

        if (Common.pluginsEnabled) {
            require('./plugin').invokeTrigger('activation', 'after',activationObj);
        }

        // handle cases when activation should be approved automatically
        var demoUserList = [];
        if (Common.demoUserList) {
            demoUserList = Common.demoUserList;
        }

        if (Common.autoActivation || (demoUserList.indexOf(email) > -1)) {
            var newreq = {
                params: {
                    token: emailtoken
                },
                connection: {}
            };
            var newres = {
                send: function () {
                    logger.info("Autoactivation: \n", arguments);
                }
            };
            // send request to the activation link handler and quit
            require('./activationLink.js').func(newreq, newres, null);
            return;
        }

        // prepare notifications

        var senderEmail = Common.emailSender.senderEmail;
        var senderName = Common.emailSender.senderName;

        // define to recepient and subject based on device approval type
        var toEmail = '';
        var notifyAdminsByNotification = false;
        var emailSubject = '';
        var toName = '';
        let templateSettings;
        // a portal browser (SysAid 13793) gets the desktop (browser) texts on any server
        const desktopTexts = useDesktopTexts(deviceid);
        if (desktopTexts) {
            const Bowser = require("bowser");
            const browser = Bowser.getParser(req.headers['user-agent']).getBrowser();
            templateSettings = {
                first,
                last,
                email,
                browser : `${browser.name} ${browser.version}`,
                ip: clientIP
            }
        }

        if (deviceapprovaltype == 0) { // default behavior, user approve himself
            if (userObj.orgemail && userObj.orgemail.length > 2) {
                toEmail = userObj.orgemail;
            } else {
                toEmail = email;
            }
            toName = first + " " + last;

            if (desktopTexts) {
                emailSubject = locale.getValue("desktopSignupEmailSubject", Common.defaultLocale)
            } else {
                emailSubject = locale.getValue("createPlayerEmailSubject", Common.defaultLocale);//'Create a Player';
            }

        } else if (deviceapprovaltype == 1) { // manually only by admin
            if (notifieradmin == "PUSH@nubo.local") {
                notifyAdminsByNotification = true;
                toEmail = "";
            } else {
                toEmail = notifieradmin;
            }
            toName = notifieradmin;
            if (desktopTexts) {
                emailSubject =  _.template(locale.getValue("desktopSignupEmailSubject", Common.defaultLocale))(templateSettings);
            } else {
                emailSubject = util.format(locale.getValue("createPlayerEmailSubjectToAdmin", Common.defaultLocale), first, last);
            }

        } else if (deviceapprovaltype == 2) { // both for admin and user
            if (notifieradmin == "PUSH@nubo.local") {
                notifyAdminsByNotification = true;
                toEmail = email;
            } else {
                toEmail = [notifieradmin, email];
            }
            toName = '';

            if (desktopTexts) {
                emailSubject =  _.template(locale.getValue("desktopSignupEmailSubject", Common.defaultLocale))(templateSettings);
            } else {
                emailSubject = util.format(locale.getValue("createPlayerEmailSubjectToAdmin", Common.defaultLocale), first, last);
            }

        } else if (deviceapprovaltype == 3) { // send SMS to subscriber
            if (phoneNumber === "") {
                // Remove the option to extract the phone number from the email address without masked id
                // Instead query the user table for the phone number
                // let emailArr = email.split("@");
                // phoneNumber = "+" + emailArr[0];
                phoneNumber =  userObj.mobilephone;
                if (!phoneNumber) {
                    throw new Error("No phone number found for user " + email);
                }
            } else {
                phoneNumber = "+" + phoneNumber;
            }
            emailtoken = commonUtils.generateRandomSMSCode();
            await Common.db.Activation.update({
                emailtoken: emailtoken,
                phone_number: phoneNumber,
                deviceapprovaltype: deviceapprovaltype
            }, {
                where: {
                    activationkey: token,
                    email: email,
                    deviceid: deviceid,
                    devicetype: deviceType,
                    maindomain: domainEmail
                }
            });
            logger.info("Sending activation SMS to " + phoneNumber + ". Code: " + emailtoken);
            if (phoneNumber.startsWith("+97255888")) {
                logger.info("Ignore messages to +97255888 numbers (debug only");
                return;
            }
            smsNotification.sendSmsNotificationInternal(phoneNumber,
                locale.format("activationSmsMessage",emailtoken),
                null, function (message, status) {
                logger.info(message);
            });

        }
        if (notifyAdminsByNotification == true) { // notify nubo admins by push notifications
            let pushTitle;
            let pushText;
            if (desktopTexts) {
                pushTitle = locale.getValue("desktopSignupReqNotifTitle");  //"Nubo Player Activation Request";
                pushText =  _.template(locale.getValue("desktopSignupReqNotifText", Common.defaultLocale))(templateSettings);
            } else {
                pushTitle = locale.getValue("activationReqNotifTitle");  //"Nubo Player Activation Request";
                pushText = locale.format("activationReqNotifText", first, last, email);
            }
            Notifications.sendNotificationToAdmins(domainEmail, pushTitle, pushText);
        }

        if (toEmail !== "") {
            // send email if reciepient found
            var activationLinkURL = Common.dcURL + "activationLink?token=" + encodeURIComponent(emailtoken) + "&email=" + encodeURIComponent(email);
            logger.info(`Activation Link: ${activationLinkURL}`);

            // setup e-mail data with unicode symbols
            var mailOptions = {
                from: senderEmail,
                // sender address
                fromname: senderName,
                to: toEmail,
                // list of receivers
                toname: toName,
                subject: emailSubject,
            };

            if (desktopTexts) {
                templateSettings.link = activationLinkURL;
                mailOptions.text = _.template(locale.getValue("desktopSignupEmailBody", Common.defaultLocale))(templateSettings);
                mailOptions.html = _.template(locale.getValue("desktopSignupEmailBodyHTML", Common.defaultLocale))(templateSettings);
            } else {
                mailOptions.text = locale.format("createPlayerEmailBody", first, last, activationLinkURL);
                mailOptions.html = locale.format("createPlayerEmailBodyHTML", first, last, activationLinkURL, first, last)

            }

            //logger.info(`mailOptions: ${JSON.stringify(mailOptions,null,2)}, templateSettings: ${JSON.stringify(templateSettings,null,2)}`);

            Common.mailer.send(mailOptions, function (success, message) {
                if (!success) {
                    logger.info("email send error: " + message);
                }
            });
        }

        // send SMS only if user can approve himself
        if (Common.activateBySMS && (deviceapprovaltype == 0 || deviceapprovaltype == 2)) {
            var mobilePhone = userObj.mobilephone != null ? userObj.mobilephone : '';
            // some validation on mobile phone even they are coming from the data base
            if (mobilePhone != null && mobilePhone.length > 0 && mobilePhone.length < 20) {
                smsNotification.sendSmsNotificationInternal(mobilePhone, 'Click your Nubo activation link ' + activationLinkURL, null, function (message, status) {
                    logger.info(message);
                });
            }
        }

        if (Common.isEnterpriseEdition()) {
            var appid = deviceid + "_" + token;
            const auditExtra = {
                dcname: Common.dcName,
                devicetype: deviceType,
                alreadyuser: alreadyUser,
                deviceid: deviceid
            };
            if (entraIdentity) {
                auditExtra.identifiedBy = 'entra';
                auditExtra.tid = entraIdentity.tid;
                auditExtra.oid = entraIdentity.oid;
            }
            Common.getEnterprise().audit(appid, 'Activation request', clientIP, {
                email: email,
                firstname: first,
                lastname: last,
                title: title
            }, auditExtra);
        }


    } catch (err) {
        if (!responseSent) {
            if (err instanceof APIException) {
                logger.info(`Activate request error. status: ${err.status}, message: ${err.message}`);
                res.send({
                    status: err.status,
                    message: err.message
                });
            } else if (err instanceof RedirectException) {
                res.send({
                    status: err.status,
                    message: err.message,
                    mgmtURL: err.mgmtURL
                });
            } else {
                logger.error(`Activate internal error: ${err}`, err);
                res.send({
                    status: 1,
                    message: "Internal error"
                });
            }
        } else {
            logger.error(`Activate internal error: ${err}`, err);
        }
    }
}

/**
 * The enterprise Entra sign-in module, or null when Microsoft sign-in is not available
 * (not enterprise edition, enterprise module missing/unlicensed, or an older module).
 */
function getEntraSignIn() {
    if (!Common.isEnterpriseEdition()) {
        return null;
    }
    try {
        const ent = Common.getEnterprise();
        const entraSignIn = ent && ent.entraSignIn;
        if (entraSignIn && typeof entraSignIn.resolveActivationUser === 'function') {
            return entraSignIn;
        }
    } catch (err) {
        logger.info(`Activate: enterprise module not available for Microsoft sign-in: ${err}`);
    }
    return null;
}

function isSignInError(err) {
    return !!err && err.name === 'SignInError' && Number.isInteger(err.status) &&
        err.status >= Common.STATUS_ENTRA_SIGNIN_UNAVAILABLE && err.status <= Common.STATUS_ENTRA_USER_NOT_FOUND;
}

/**
 * Resolve the Nubo user of a Microsoft Entra ID token.
 * @returns {Promise<{email: string, tid: string, oid: string}>}
 * @throws APIException (status 40-43), RedirectException (from checkRedirection), other errors are internal
 */
async function resolveEntraUser(entraIdToken, clientIP) {
    const entraSignIn = getEntraSignIn();
    if (!entraSignIn) {
        logger.info(`Activate: Microsoft sign-in is not available (no enterprise module), ip: ${clientIP}`);
        throw new APIException("Microsoft sign-in is not available", Common.STATUS_ENTRA_SIGNIN_UNAVAILABLE);
    }
    let r;
    try {
        r = await entraSignIn.resolveActivationUser(entraIdToken, { clientIP, checkRedirection });
    } catch (err) {
        if (isSignInError(err)) {
            throw new APIException(err.message, err.status);
        }
        throw err;
    }
    if (!r || typeof r.email !== 'string' || !r.email) {
        throw new Error("resolveActivationUser returned no email");
    }
    return r;
}

/*
    Map of all ip address accessed activation
*/
let activateIPs = {

}

const DOS_TTL = 1000 * 600; // 10 minutes TTL
const DOS_MAX_ATTEMPTS = 30; // not more than 30 attemots from the same ip in 10 minutes

/**
 * Check that this IP not accessed the service too many time to prevent DOS attacks
 * @param {*} clientIP
 */
function checkDOS(clientIP) {
    if (!clientIP) {
        throw new APIException("Invalid client IP", 1);
    }
    var now = new Date().getTime();
    let obj = activateIPs[clientIP];
    if (obj) {
        // check that value not expired
        const objTime = now - obj.now;
        if (objTime > DOS_TTL) {
            obj = null;
        }
    }
    if (!obj) {
        obj = {
            now,
            cnt: 0
        };
    }
    obj.cnt++;
    activateIPs[clientIP] = obj;
    if (obj.cnt > DOS_MAX_ATTEMPTS) {
        logger.info("Activate too many user attmepts for ip: " + clientIP);
        throw new APIException("Too many activate attemps", 1);
    }
}

// Event log Const
var EV_CONST = eventLog.EV_CONST;
const { getClientIp } = require('./clientIp.js');
var EV_CREATE_PLAYER = EV_CONST.EV_CREATE_PLAYER;
var INFO = EV_CONST.INFO;

function createLogEvents(deviceid, email, domain, firstName, lastName, regid, creationData, deviceType, activationKey, clientip) {
    var eventtype = EV_CREATE_PLAYER;
    var extra_info = 'email:' + email + ' firstName:' + firstName + ' lastName:' + lastName +
        ' regid:' + regid + ' creationData:' + creationData + ' deviceType:' + deviceType +
        ' activationKey:' + activationKey;

    // Create event in Eventlog
    eventLog.createEvent(eventtype, email, domain, extra_info, INFO, function (err) {
        if (err) {
            logger.error(err);
        }
    }, null, clientip);
}

/**
 * Client the activateIPs map from expired objects
 */
setTimeout(function () {
    var now = new Date().getTime();
    for (const clientIP in activateIPs) {
        const obj = activateIPs[clientIP];
        console.log(`${clientIP}: ${JSON.stringify(obj)}`);
        const objTime = now - obj.now;
        if (objTime > DOS_TTL) {
            delete activateIPs[clientIP];
        }
    }
}, 1000 * 60);

/**
 * Check if we need to redirect the user to another data center
 * @param {*} email
 */
async function checkRedirection(email) {
    if (Common.orgRedirectionMap) {
        let orgRedirectionMap = (Common.orgRedirectionMap ? Common.orgRedirectionMap : {});
        var emailDomain = await User.getUserDomainPromise(email);
        var redirect = orgRedirectionMap[emailDomain];
        if (redirect && redirect != Common.dcURL) {
            const msg = "Redirecting user from " + emailDomain + " to " + redirect;
            logger.info(msg);
            throw new RedirectException(msg, redirect);
        }
    }
}


/**
 * Whether the approval email/push of this device uses the desktop (browser) texts: on a desktop server (as before),
 * and for a web portal browser (device id "portal-" + lowercase UUID, SysAid 13793) on any server
 * @param {string} deviceid
 * @returns {boolean}
 */
function useDesktopTexts(deviceid) {
    if (isPortalDeviceId(deviceid)) {
        return true;
    }
    return !!Common.isDesktop();
}

module.exports = {
    func: activate,
    checkRedirection,
    useDesktopTexts
}