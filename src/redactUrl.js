"use strict";

// A Microsoft Entra ID token is accepted only in a POST /activate body. One sent in a URL is rejected
// (activateDevice.js: status 1 "Invalid request"), but must never reach a log: the parameter filter's
// error log and the access log both print req.url.

/**
 * Return the URL with the value of any entraIdToken query parameter replaced, for logs.
 * @param {string} reqUrl
 * @returns {string}
 */
function redactUrl(reqUrl) {
    const str = String(reqUrl || '');
    const qIdx = str.indexOf('?');
    if (qIdx === -1) {
        return str;
    }
    const pairs = str.substring(qIdx + 1).split('&').map(function(pair) {
        const eqIdx = pair.indexOf('=');
        const rawKey = eqIdx === -1 ? pair : pair.substring(0, eqIdx);
        let key;
        try {
            key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
        } catch (e) {
            key = rawKey;
        }
        if (key.trim().toLowerCase() === 'entraidtoken') {
            return rawKey + '=[redacted]';
        }
        return pair;
    });
    return str.substring(0, qIdx + 1) + pairs.join('&');
}

/** Redact every URL (anything with a '?') inside a log message. */
function redactMessage(msg) {
    return String(msg).replace(/\S*\?\S*/g, redactUrl);
}

/**
 * Middleware, registered before the parameter filter and the access log: redacts an entraIdToken value
 * in req.url. req.query was already parsed by Express from the original URL, so the /activate handler
 * still sees the parameter and rejects the request.
 */
function redactUrlMiddleware(req, res, next) {
    if (typeof req.url === 'string' && req.url.indexOf('?') !== -1) {
        const redacted = redactUrl(req.url);
        if (redacted !== req.url) {
            req.url = redacted;
            if (typeof req.originalUrl === 'string') {
                req.originalUrl = redactUrl(req.originalUrl);
            }
        }
    }
    next();
}

module.exports = {
    redactUrl,
    redactMessage,
    redactUrlMiddleware
};
