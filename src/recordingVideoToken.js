"use strict";

const crypto = require('crypto');
const Common = require('./common.js');
const logger = Common.getLogger(__filename);

/**
 * Signed, short-lived URLs for one session recording's video (SysAid 13821 M7).
 *
 * The admin console's <video> element cannot send the Authorization header, and the admin token must not appear in
 * a URL (access logs, browser history). The console asks for a URL with its header
 * (GET api/recordings/<session>/<start>?videoUrl=Y, same permission as the video GET) and plays
 * /api/recordingVideo/<token>, which needs no login: the token itself says which recording it opens and until when.
 *
 * Token: base64url(JSON {maindomain, session_id, start_time, exp}) "." base64url(HMAC-SHA256(secret, first part)).
 * exp is a ms epoch. The secret is shared by every REST worker (and management host) through Redis: created once
 * (SET NX) under SECRET_KEY, cached per process for SECRET_CACHE_MS. Flushing Redis creates a new secret: URLs
 * issued before stop working (the console asks for a new one when it opens the player).
 */
const RecordingVideoToken = {
    SECRET_KEY: 'recordings_video_url_secret',
    TTL_MS: 60 * 60 * 1000,
    SECRET_CACHE_MS: 10 * 60 * 1000,
    /** path prefix of the signed video URL (the token follows) */
    PATH: '/api/recordingVideo/',

    /** tests: a fake client with promise get/set */
    backend: null,
    _cache: null, // { secret: Buffer, at }

    client() {
        return RecordingVideoToken.backend || Common.redisClient || null;
    },

    /**
     * The shared secret (Buffer). Throws when Redis is not reachable.
     */
    async getSecret() {
        const cache = RecordingVideoToken._cache;
        if (cache && Date.now() - cache.at < RecordingVideoToken.SECRET_CACHE_MS) {
            return cache.secret;
        }
        const c = RecordingVideoToken.client();
        if (!c) {
            throw new Error('no redis client');
        }
        await c.set(RecordingVideoToken.SECRET_KEY, crypto.randomBytes(32).toString('hex'), 'NX');
        const hex = await c.get(RecordingVideoToken.SECRET_KEY);
        if (!hex || typeof hex !== 'string' || hex.length < 32) {
            throw new Error('recording video secret missing in redis');
        }
        const secret = Buffer.from(hex, 'utf8');
        RecordingVideoToken._cache = { secret, at: Date.now() };
        return secret;
    },

    _mac(secret, data) {
        return crypto.createHmac('sha256', secret).update(data).digest('base64url');
    },

    /**
     * @param {{maindomain: string, session_id: string, start_time: string, exp: number}} payload
     * @param {Buffer} secret
     * @returns {string} token
     */
    sign(payload, secret) {
        const body = Buffer.from(JSON.stringify({
            maindomain: payload.maindomain,
            session_id: payload.session_id,
            start_time: payload.start_time,
            exp: payload.exp,
        }), 'utf8').toString('base64url');
        return `${body}.${RecordingVideoToken._mac(secret, body)}`;
    },

    /**
     * Check a token: well formed, signature (constant-time compare), not expired.
     * @param {string} token
     * @param {Buffer} secret
     * @param {number} [now] - ms epoch
     * @returns {{maindomain: string, session_id: string, start_time: string, exp: number}|null}
     */
    verify(token, secret, now = Date.now()) {
        if (typeof token !== 'string' || token.length > 4096) {
            return null;
        }
        const parts = token.split('.');
        if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) {
            return null;
        }
        const expected = Buffer.from(RecordingVideoToken._mac(secret, parts[0]), 'utf8');
        const given = Buffer.from(parts[1], 'utf8');
        if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
            return null;
        }
        let payload;
        try {
            payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        } catch (err) {
            return null;
        }
        if (!payload || typeof payload !== 'object' || typeof payload.maindomain !== 'string' ||
            typeof payload.session_id !== 'string' || typeof payload.start_time !== 'string' ||
            typeof payload.exp !== 'number' || !isFinite(payload.exp)) {
            return null;
        }
        if (payload.exp <= now) {
            return null;
        }
        return payload;
    },

    /**
     * A signed URL for one recording
     * @returns {Promise<{url: string, expiresAt: number}>}
     */
    async issue(maindomain, session_id, start_time, now = Date.now()) {
        const secret = await RecordingVideoToken.getSecret();
        const exp = now + RecordingVideoToken.TTL_MS;
        const token = RecordingVideoToken.sign({ maindomain, session_id, start_time, exp }, secret);
        return { url: `${RecordingVideoToken.PATH}${token}`, expiresAt: exp };
    },

    /**
     * Check a token from a request (null when bad, expired, or the secret cannot be read)
     */
    async check(token) {
        try {
            return RecordingVideoToken.verify(token, await RecordingVideoToken.getSecret());
        } catch (err) {
            logger.error(`recordingVideoToken: cannot check a token: ${err}`);
            return null;
        }
    },
};

module.exports = RecordingVideoToken;
