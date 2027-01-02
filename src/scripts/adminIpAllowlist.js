"use strict";

/**
 * Recovery for an administrator locked out by the Admin Portal IP allowlist. Run it on the management server:
 *   node src/scripts/adminIpAllowlist.js status
 *   node src/scripts/adminIpAllowlist.js off        (the list is kept)
 */
const Common = require('../common.js');

Common.loadCallback = function(err, firstTimeLoad) {
    if (err) {
        console.error(`Error: ${err}`);
        process.exit(1);
    }
    if (!firstTimeLoad) return;
    const allowlist = require('../adminIpAllowlist.js');
    const action = process.argv[2];
    (async () => {
        if (action === 'off') {
            await allowlist.setEnabled(false);
        } else if (action !== 'status') {
            console.error('usage: adminIpAllowlist.js status|off');
            process.exit(2);
        }
        const list = await allowlist.load();
        console.log(`Admin Portal IP allowlist: ${list.enabled ? 'on' : 'off'}`);
        list.entries.forEach(e => console.log(`  ${e.ip}  ${e.description}`));
        process.exit(0);
    })().catch(e => {
        console.error(`Error: ${e}`);
        process.exit(1);
    });
};
