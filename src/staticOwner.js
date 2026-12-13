"use strict";

const cluster = require('cluster');
const Common = require('./common.js');

/**
 * Which process owns the static folders (SysAid 13821 M5).
 *
 * Exactly one process per management installation does static-folder work: staging plugin copies, copying them into
 * and removing them from src/plugins, check:plugin, builds of the old admin, admin-next and desktop, and the startup
 * cleanup of staged / unbuilt copies. Every other REST worker serves the built folders, takes the REST requests and
 * reads the admin pages status from the shared store (adminPagesStore.js); the work reaches the owner through the
 * Redis "plugin" channel (Plugin.sendMessage: init / delete), which every process subscribes to.
 *
 * The owner:
 * - single process (restserver.js run directly, as bin/stack does): that process, no configuration needed;
 * - cluster (multithreadserver.js forks Common.NumOfTreads workers): the worker the master forked with
 *   NUBO_STATIC_OWNER=1. The master gives it to its first worker and, when the owner worker exits, to the worker it
 *   forks in its place. The master forks the replacement only after the old owner's exit, so two owners never run at
 *   once, and the new owner's startup cleanup cannot remove a copy the old one was still working on.
 *   The owner is local to the machine: each management host builds its own static folders.
 */
const StaticOwner = {
    ENV: 'NUBO_STATIC_OWNER',

    /** tests: a function that replaces the cluster part (isOwnerProcess) of the check */
    override: null,

    /**
     * Is this process the one that may change and build the static folders (cluster part only: staticFolders.js
     * runs only in the rest server)
     */
    isOwnerProcess() {
        if (typeof StaticOwner.override === 'function') {
            return !!StaticOwner.override();
        }
        if (!cluster.isWorker) {
            return true;
        }
        return process.env[StaticOwner.ENV] === '1';
    },

    /**
     * Is this process the rest server process that owns the static folders (plugin admin pages work and status)
     */
    isOwner() {
        if (Common.isDaemonProcess || Common.isRestServer !== true) {
            return false;
        }
        return StaticOwner.isOwnerProcess();
    },
};

module.exports = StaticOwner;
