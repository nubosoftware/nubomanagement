"use strict"

var Common = require('./common.js');
var logger = Common.getLogger(__filename);
var _ = require('underscore');
var Netmask = require('netmask').Netmask;
const URL = require('url');
const validate = require("validate.js");
const path = require('path');
var fs = require("fs");
const execFile = require('child_process').execFile;
const spawn = require('child_process').spawn;

function webclientAllowedToaccess(ip) {

    var allowedSubnets = Common.webClientSubnets;
    var allowed = _.find(Common.webClientSubnets, function(subnet) {
        var block = new Netmask(subnet);
        return block.contains(ip)
    });

    if (allowed) {
        return true;
    } else {
        return false;
    }
}

function checkDataCenterStatus(req, res, next) {

    if (!Common.isEnterpriseEdition()) {
        var response = {
            status: Common.STATUS_OK,
            msg: "data center is avalible"
        };

        res.send(response);
        return;
    }

    Common.getEnterprise().dataCenter.isDataCenterOnline(Common.dcName, function(err, isOnline) {
        if (err) {
            logger.error("checkDataCenterStatus: " + err);
            var response = {
                status: Common.STATUS_DATA_CENTER_UNAVALIBLE,
                msg: "data center isn't avalible"
            };

            res.send(response);
            return;
        }

        if (isOnline) {
            var response = {
                status: Common.STATUS_OK,
                msg: "data center is avalible"
            };

            res.send(response);
            return;
        } else {
            logger.error("checkDataCenterStatus: data center isn't online");
            var response = {
                status: Common.STATUS_DATA_CENTER_UNAVALIBLE,
                msg: "data center isn't avalible"
            };

            res.send(response);
            return;
        }
    });
}

function buildPath() {

    var illegalPath = 'ILLEGAL_PATH';
    var newPath = [];
    var size = arguments.length;
    for (var arg of arguments) {

        try {
            var res = validate.single(arg, Common.constraints.pathConstrRequested);
            if (res) {
                logger.error("buildPath: " + res + ", path \'" + arg + "\'");
                return illegalPath;
            }
        } catch (error) {
            logger.error("buildPath: " + error.toString() + ", path \'" + arg + "\'");
            return illegalPath;
        }

        newPath.push(path.resolve("/" + arg));
    }

    var ret = path.join.apply(null, newPath);
    if (arguments[size-1].slice(-1) === "/" && arguments[size-1] !== "/") {
        ret += "/";
    }
    return ret;
}

function ensureExists(path, mask, cb) {
    if (typeof mask == 'function') { // allow the `mask` parameter to be optional
        cb = mask;
        mask = 0o777;
    }
    fs.mkdir(path, mask, function(err) {
        if (err) {
            if (err.code == 'EEXIST')
                cb(null); // ignore the error if the folder already exists
            else
                cb(err); // something else went wrong
        } else
            cb(null); // successfully created folder
    });
}

function getUploadDir() {
    return Common.rootDir + '/upload';
}

function moveFile(oldPath, newPath, callback) {
    fs.stat(oldPath,(err,stats) => {
        if (err) {
            error("Move file stats error: ",err);
            callback(err);
        }
        fs.rename(oldPath, newPath, function (err) {
            if (err) {
                if (err.code === 'EXDEV') {
                    copy();
                } else {
                    callback(err);
                }
                return;
            }
            callback();
        });
    });


    function copy() {
        var readStream = fs.createReadStream(oldPath);
        var writeStream = fs.createWriteStream(newPath);

        readStream.on('error', callback);
        writeStream.on('error', callback);

        readStream.on('close', function () {
            fs.unlink(oldPath, callback);
        });

        readStream.pipe(writeStream);
    }
}


class ExecCmdError extends Error {
    constructor(msg,err,stdout,stderr) {
        super(msg);
        this.err = err;
        this.stdout = stdout;
        this.stderr = stderr;
    }
}

/**
 * Run command using execFile
 * Return promise with object contains stdout and stderr
 * @param {String} cmd
 * @param {Array} params
 * @param {*} options
 * @returns Promise
 */
function execCmd(cmd,params,options) {
    if (options && options.killTree) {
        return execCmdTree(cmd, params, options);
    }
    return new Promise((resolve, reject) => {
        let opts = {maxBuffer: 1024 * 1024 * 10};
        if (options) {
            _.extend(opts, options)
        }
        execFile(cmd, params, opts , function (error, stdout, stderr) {
            if (error) {
                let e = new ExecCmdError(`${error}`,error,stdout,stderr);
                reject(e);
            }
            //logger.info("execCmd: " + "\'" + stdout + "\'");
            resolve({
                stdout,
                stderr
            });
            return;
        });
    });
}


/** process groups of running execCmdTree commands (pid of the group leader) */
const activeTrees = new Set();
let treeExitHook = false;

/**
 * Send a signal to a whole process group. Returns false when the group is gone.
 */
function killTree(pid, signal) {
    try {
        process.kill(-pid, signal);
        return true;
    } catch (err) {
        if (err.code !== 'ESRCH') {
            logger.warn(`killTree: cannot send ${signal} to process group ${pid}: ${err}`);
        }
        return false;
    }
}

/**
 * execCmd with options.killTree: the command runs in its own process group (spawn detached), and its timeout
 * (options.timeout, ms) kills the whole group, so the processes it started (npm -> sh -> vue-tsc / vite) never outlive
 * it: SIGTERM to the group, then SIGKILL after options.killGraceMs (default 10 s); once the command is gone the group
 * gets a SIGKILL as well, for any child that left its stdout/stderr. The promise settles when the command's output is
 * closed. A command killed by the timeout rejects with an ExecCmdError whose err has killed = true (as execFile's).
 * A process exit kills the running groups (they are detached, so they would survive it otherwise).
 * Same result shape as execCmd: {stdout, stderr}; a failure rejects with ExecCmdError.
 */
function execCmdTree(cmd, params, options) {
    const { timeout, killGraceMs, maxBuffer, killTree: _kt, ...rest } = options;
    const grace = killGraceMs > 0 ? killGraceMs : 10000;
    const max = maxBuffer > 0 ? maxBuffer : 1024 * 1024 * 10;
    if (!treeExitHook) {
        treeExitHook = true;
        process.on('exit', () => {
            for (const pid of activeTrees) {
                killTree(pid, 'SIGKILL');
            }
        });
    }
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(cmd, params || [], Object.assign({}, rest, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] }));
        } catch (err) {
            reject(new ExecCmdError(`${err}`, err, "", ""));
            return;
        }
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let timer = null;
        let graceTimer = null;
        let done = false;
        const keep = (buf, chunk) => {
            const s = buf + chunk;
            return s.length > max ? s.slice(s.length - max) : s;
        };
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d) => { stdout = keep(stdout, d); });
        child.stderr.on('data', (d) => { stderr = keep(stderr, d); });
        if (child.pid) {
            activeTrees.add(child.pid);
        }
        const finish = () => {
            done = true;
            clearTimeout(timer);
            clearTimeout(graceTimer);
            if (child.pid) {
                activeTrees.delete(child.pid);
            }
        };
        if (timeout > 0) {
            timer = setTimeout(() => {
                timedOut = true;
                killTree(child.pid, 'SIGTERM');
                graceTimer = setTimeout(() => {
                    if (!done) {
                        logger.warn(`execCmd: ${cmd} did not stop after SIGTERM; sending SIGKILL to its process group`);
                        killTree(child.pid, 'SIGKILL');
                    }
                }, grace);
            }, timeout);
        }
        child.on('error', (err) => {
            if (done) {
                return;
            }
            finish();
            reject(new ExecCmdError(`${err}`, err, stdout, stderr));
        });
        child.on('close', (code, signal) => {
            if (done) {
                return;
            }
            if (timedOut) {
                // the command is gone: whatever is left of its group goes too
                killTree(child.pid, 'SIGKILL');
            }
            finish();
            if (code === 0 && !timedOut) {
                resolve({ stdout, stderr });
                return;
            }
            const err = new Error(`Command failed: ${[cmd, ...(params || [])].join(' ')}` +
                (timedOut ? ` (timed out after ${timeout} ms)` : signal ? ` (signal ${signal})` : ` (exit code ${code})`));
            err.code = code;
            err.signal = signal;
            err.killed = timedOut;
            reject(new ExecCmdError(`${err.message}`, err, stdout, stderr));
        });
    });
}

/**
 * Genrate random X digit number
 * @param {*} length
 * @returns
 */
function generateRandomSMSCode(length) {
    if (!length) {
        length = Common.randomSMSCodeLength;
        if (!length) {
            length = 5;
        }
    }
    var code = "";
    for (var i = 0; i < length; i++) {
        code += Math.floor(Math.random() * 10);
    }
    return code;
}

module.exports = {
    webclientAllowedToaccess: webclientAllowedToaccess,
    checkDataCenterStatus: checkDataCenterStatus,
    buildPath: buildPath,
    ensureExists: ensureExists,
    getUploadDir: getUploadDir,
    moveFile: moveFile,
    execCmd,
    execCmdTree,
    ExecCmdError,
    generateRandomSMSCode
}
