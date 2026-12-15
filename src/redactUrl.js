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

/** Query parameters whose values never go to a log (lower case): Entra ID tokens and admin login tokens */
const LOG_SECRET_PARAMS = ['entraidtoken', 'adminlogintoken'];
/** Characters of a signed recording video token kept in logs (enough to tell two apart, useless to replay) */
const VIDEO_TOKEN_PREFIX = 8;
const VIDEO_PATH_RE = /(\/api\/recordingVideo\/)([^/?#\s"]+)/g;

/**
 * Return the URL for a log line: the values of entraIdToken and adminLoginToken query parameters are replaced, and
 * a signed recording video token (/api/recordingVideo/<token>, SysAid 13821 M7) is cut after a short prefix.
 * Use it only for logs: req.url itself must keep the token (it is routed and checked).
 * @param {string} reqUrl
 * @returns {string}
 */
function redactLogUrl(reqUrl) {
    let str = String(reqUrl || '');
    str = str.replace(VIDEO_PATH_RE, function(all, prefix, token) {
        return token.length > VIDEO_TOKEN_PREFIX ? `${prefix}${token.substring(0, VIDEO_TOKEN_PREFIX)}...[redacted]` : all;
    });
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
        if (LOG_SECRET_PARAMS.includes(key.trim().toLowerCase())) {
            return rawKey + '=[redacted]';
        }
        return pair;
    });
    return str.substring(0, qIdx + 1) + pairs.join('&');
}

/** Redact every URL inside a log message (anything with a '?', and signed recording video paths). */
function redactMessage(msg) {
    return String(msg).replace(/\S*\?\S*|\S*\/api\/recordingVideo\/\S*/g, redactLogUrl);
}

/**
 * Make an accesslog middleware write redacted URLs (redactLogUrl): replaces its "%r" (request line) token. The
 * token table is shared by every accesslog logger of the process.
 * @param {object} accesslog - require('accesslog')
 */
function redactAccessLog(accesslog) {
    accesslog.tokens['r'] = function(req) {
        return req.method + ' ' + redactLogUrl(req.url).replace('"', '\\"') + ' HTTP/' + req.httpVersionMajor + '.' + req.httpVersionMinor;
    };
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
    redactLogUrl,
    redactMessage,
    redactAccessLog,
    redactUrlMiddleware
};
