var cluster = require('cluster');
var numCPUs = require('os').cpus().length;
var fs = require('fs');
var _ = require("underscore")
var async = require('async');

var Common = require('./common.js');

var logger = Common.getLogger(__filename);

//================= requires =================================
var Service;
var daemonTools;
//============================================================

var NumOfTreads = 1;
var numOfWorkers = 1;
var serverAtExitProcess = false;
var workers = {};
var daemon_proc;
// id of the worker that owns the static folders (staticOwner.js): it was forked with NUBO_STATIC_OWNER=1
var staticOwnerWorkerId = null;

/**
 * Fork a REST worker. The owner of the static folders (builds, plugin copies) gets NUBO_STATIC_OWNER=1; there is one
 * at a time: the first worker, then the worker forked in place of an owner that exited (forked only after that exit).
 */
function forkWorker(staticOwner) {
    var StaticOwner = require('./staticOwner.js');
    var env = {};
    env[StaticOwner.ENV] = staticOwner ? '1' : '0';
    var worker = cluster.fork(env);
    if (staticOwner) {
        staticOwnerWorkerId = worker.id;
        logger.info('worker ' + worker.id + ' owns the static folders');
    }
    workers[worker.id] = worker;
    return worker;
}

Common.loadCallback = function(err, firstTimeLoad) {
    if (!firstTimeLoad) // execute the following code only in the first time
        return;

    loadRequires();

    if (cluster.isMaster) {

        var daemonMonitorService = daemonTTLExpiredMonitorService();

        process.on('SIGINT', function() {
            if(serverAtExitProcess){
                return;
            }
            else {
                serverAtExitProcess = true;
            }

            if(daemon_proc) {
                daemon_proc.kill('SIGINT');
            }

            logger.info("Cluster Caught interrupt signal");

            _.each(workers, function(worker) {
                logger.info("Cluster: kill worker "+worker.process.pid);
                worker.send('shutdown');
                worker.kill('SIGINT');
            });
        });

        if ((!isNaN("" + Common.NumOfTreads)) && (Common.NumOfTreads > 0)) {
            NumOfTreads = Common.NumOfTreads
            numOfWorkers = NumOfTreads;
        }
        // Fork workers.
        for (var i = 0; i < NumOfTreads; i++) {
            var worker = forkWorker(i === 0);
            worker.on('exit', function(code, signal) {
                numOfWorkers--;
                logger.info('worker ' + this.process.pid + ' died');
                if (numOfWorkers === 0) {
                    Common.quit();
                }
            });
        }

        cluster.on('exit', function(worker, code, signal) {
            var wasStaticOwner = worker.id === staticOwnerWorkerId;
            if (wasStaticOwner) {
                staticOwnerWorkerId = null;
            }
            if (worker.suicide !== true) {
                // the replacement of the static folders owner owns them in its place
                var newWorker = forkWorker(wasStaticOwner);
                newWorker.on('exit', function(code, signal) {
                    numOfWorkers--;
                    logger.info('worker ' + this.process.pid + ' died');
                    if (numOfWorkers === 0) {
                        daemonMonitorService.stop(function(err){
                            Common.quit();
                        });
                    }
                });

                delete workers[worker.id];
            } else if (wasStaticOwner) {
                logger.warn('worker ' + worker.id + ' (static folders owner) exited and is not replaced: no worker builds the static folders');
            }
        });

        async.series([            
            function(callback) {
                if (Common.slaveManager) {
                    logger.info("multithreadserver: this management doesnt set to run daemon");
                    return callback(null);
                }

                daemonMonitorService.start();
            }
        ], function(err) {
            if (err) {
                logger.error("multithreadserver: " + err);
                process.kill(process.pid, 'SIGINT');
                return;
            }

            logger.error("multithreadserver: started");
        });


    } else {
        logger.info('worker ' + cluster.worker.id + ' started');
        require('./restserver.js').mainFunction(null, true, true);
    }
}

function daemonTTLExpired(msg) {

    if (msg !== 'expired' && msg !== 'exited') {
        logger.error("daemonTTLExpired: internal error, redis message not supported");
        return;
    }

    if(serverAtExitProcess){
        return;
    }

    if(daemon_proc){
        daemon_proc.kill('SIGKILL');
    }

    daemonTools.startDaemon(function(err, daemonProc) {
        if (err) {
            logger.error("daemonTTLExpired: " + err);
            return;
        }

        daemon_proc = daemonProc ? daemonProc : null;
        if (!daemon_proc) {
            logger.info("daemonTTLExpired: daemon is already running");
        }
    });

}

function daemonTTLExpiredMonitorService() {
    var mon = new Service(task, {
        period: 30
    });

    function task(callback) {

        if (serverAtExitProcess) {
            return;
        }

        daemonTools.startDaemon(function(err, daemonProc) {
            if (err) {
                logger.error("daemonTTLExpiredMonitorService: " + err);
                return callback(err);
            }

            if (daemonProc) {
                // we started new damon and if we had the old one - kill it.
                if (daemon_proc) {
                    daemon_proc.kill('SIGKILL');
                }

                daemon_proc = daemonProc
            }
            callback(null);
        });
    }

    return mon;
}

function loadRequires() {

    Service = require("./service.js");
    daemonTools = require('./daemonTools.js');
}
