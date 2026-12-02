"use strict";
// Optional enterprise Entra in-session SSO hooks (certificate revocation). Same gating as the session hook in
// SessionController: only with the enterprise edition, never throws, never blocks or fails the caller.
var Common = require('./common.js');
var logger = Common.getLogger(__filename);

function notify(hook /*, ...args */) {
    try {
        if (!(Common.isEnterpriseEdition && Common.isEnterpriseEdition())) return;
        const sso = Common.getEnterprise && Common.getEnterprise() && Common.getEnterprise().entraSso;
        if (!sso || typeof sso[hook] !== 'function') return;
        const p = sso[hook].apply(sso, Array.prototype.slice.call(arguments, 1));
        if (p && typeof p.catch === 'function') p.catch(err => logger.error(`entraSso.${hook} failed: ${err}`));
    } catch (err) {
        logger.error(`entraSso.${hook} failed: ${err}`);
    }
}

module.exports = { notify };
