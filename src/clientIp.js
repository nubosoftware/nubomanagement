"use strict";

/**
 * The IP address a request came from, for events and access checks. The frontend sets x-client-ip on every request it
 * forwards (it overwrites a value sent by the client).
 */
const net = require('net');

/**
 * One canonical text per address: "::ffff:1.2.3.4" -> "1.2.3.4", IPv6 compressed and lower case.
 * @param {string} raw
 * @returns {string} '' when raw is not exactly one IP address (range, wildcard, host name...)
 */
function normalizeIp(raw) {
    let ip = String(raw === undefined || raw === null ? '' : raw).trim();
    if (net.isIPv6(ip) && !ip.includes('%')) {
        ip = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
        const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
        if (mapped) {
            const hi = parseInt(mapped[1], 16);
            const lo = parseInt(mapped[2], 16);
            ip = [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
        }
        return ip;
    }
    return net.isIPv4(ip) ? ip : '';
}

/**
 * @param {object} req
 * @returns {string} canonical client IP, '' when unknown
 */
function getClientIp(req) {
    if (!req) {
        return '';
    }
    const header = req.headers && req.headers['x-client-ip'];
    const socket = req.socket || req.connection;
    return normalizeIp(header || (socket && socket.remoteAddress));
}

module.exports = { normalizeIp, getClientIp };
