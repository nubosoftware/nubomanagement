"use strict";

/**
 * Tests for the signed recording video URL (SysAid 13821 M7): src/recordingVideoToken.js (sign / verify / expiry /
 * tamper / shared secret), the routes in src/ControlPanel/restGet.js + recordings.js (GET api/recordings/<s>/<t>
 * ?videoUrl=Y, GET /api/recordingVideo/<token>, range bounds for both video GETs), the login-filter exclusion
 * (authFilterExcludes NOLOGIN_REGEX) and the log redaction (src/redactUrl.js).
 *
 * Run with:  node --test --test-force-exit test/recordingVideo.test.js
 */

const { test, before, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");
const Common = require("../src/common.js");
// requiring common.js starts its settings loader (no Settings.json here): let it fail quietly
Common.fs.watchFile = () => {};
const RecordingVideoToken = require("../src/recordingVideoToken.js");
const { redactLogUrl, redactMessage, redactAccessLog } = require("../src/redactUrl.js");
let recordings;
let restGet;

before(async () => {
    await Common.initPromise.catch(() => {});
    // longOperationsNotif.js (required by recordings.js) binds Common.redisClient at load
    if (!Common.redisClient) {
        Common.redisClient = { get() {}, set() {}, del() {} };
    }
    recordings = require("../src/ControlPanel/recordings.js");
    restGet = require("../src/ControlPanel/restGet.js");
});

/** Fake Redis with SET NX semantics (promise API) */
function fakeRedis() {
    const data = new Map();
    return {
        data,
        async set(key, value, nx) {
            if (nx === "NX" && data.has(key)) {
                return null;
            }
            data.set(key, value);
            return "OK";
        },
        async get(key) {
            return data.has(key) ? data.get(key) : null;
        },
    };
}

const SECRET = Buffer.from("0123456789abcdef0123456789abcdef0123456789abcdef");
const NOW = 1_800_000_000_000;
const PAYLOAD = { maindomain: "nubo0.com", session_id: "sess-1", start_time: "2026-12-01T10:00:00.000Z", exp: NOW + 3600_000 };

// ---------------------------------------------------------------- token

test("sign / verify: round trip; expired, tampered payload or signature, other secret -> null", () => {
    const token = RecordingVideoToken.sign(PAYLOAD, SECRET);
    assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(RecordingVideoToken.verify(token, SECRET, NOW), PAYLOAD);
    assert.equal(RecordingVideoToken.verify(token, SECRET, PAYLOAD.exp), null, "expires at exp");
    assert.equal(RecordingVideoToken.verify(token, SECRET, PAYLOAD.exp + 1), null);

    const [body, sig] = token.split(".");
    // another recording / org / longer life with the old signature
    for (const change of [{ session_id: "sess-2" }, { maindomain: "other.com" }, { exp: PAYLOAD.exp + 86400_000 }]) {
        const forged = Buffer.from(JSON.stringify(Object.assign({}, PAYLOAD, change))).toString("base64url");
        assert.equal(RecordingVideoToken.verify(`${forged}.${sig}`, SECRET, NOW), null, JSON.stringify(change));
    }
    const flip = (str, i) => str.substring(0, i) + (str[i] === "A" ? "B" : "A") + str.substring(i + 1);
    assert.equal(RecordingVideoToken.verify(`${flip(body, 3)}.${sig}`, SECRET, NOW), null);
    assert.equal(RecordingVideoToken.verify(`${body}.${flip(sig, 5)}`, SECRET, NOW), null);
    assert.equal(RecordingVideoToken.verify(`${body}.${sig.substring(1)}`, SECRET, NOW), null, "shorter signature");
    assert.equal(RecordingVideoToken.verify(token, Buffer.from("another secret, 32 bytes or more...."), NOW), null);
});

test("verify rejects malformed tokens and signed payloads with missing or wrong fields", () => {
    for (const bad of [undefined, null, 42, "", "abc", "a.b.c", "a b.c", "a.b/c", `${"a".repeat(5000)}.b`]) {
        assert.equal(RecordingVideoToken.verify(bad, SECRET, NOW), null, String(bad));
    }
    const signRaw = (obj) => {
        const body = Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj)).toString("base64url");
        return `${body}.${RecordingVideoToken._mac(SECRET, body)}`;
    };
    assert.equal(RecordingVideoToken.verify(signRaw("not json"), SECRET, NOW), null);
    assert.equal(RecordingVideoToken.verify(signRaw([1, 2]), SECRET, NOW), null);
    assert.equal(RecordingVideoToken.verify(signRaw(Object.assign({}, PAYLOAD, { exp: "never" })), SECRET, NOW), null);
    const { session_id, ...noSession } = PAYLOAD;
    assert.ok(session_id);
    assert.equal(RecordingVideoToken.verify(signRaw(noSession), SECRET, NOW), null);
    assert.deepEqual(RecordingVideoToken.verify(signRaw(PAYLOAD), SECRET, NOW), PAYLOAD);
});

test("secret: created once in Redis (SET NX) and shared by every worker; cached per process", async () => {
    const saved = { backend: RecordingVideoToken.backend, cache: RecordingVideoToken._cache };
    const redis = fakeRedis();
    RecordingVideoToken.backend = redis;
    try {
        RecordingVideoToken._cache = null;
        const a = await RecordingVideoToken.getSecret();
        RecordingVideoToken._cache = null; // another worker
        const b = await RecordingVideoToken.getSecret();
        assert.ok(a.equals(b));
        assert.equal(redis.data.size, 1);
        assert.ok(redis.data.get(RecordingVideoToken.SECRET_KEY).length >= 64);
        // a URL issued by one worker is accepted by another
        const { url, expiresAt } = await RecordingVideoToken.issue("nubo0.com", "s1", "2026-12-01T10:00:00.000Z", NOW);
        assert.equal(expiresAt, NOW + RecordingVideoToken.TTL_MS);
        assert.equal(RecordingVideoToken.TTL_MS, 3600_000);
        assert.ok(url.startsWith("/api/recordingVideo/"));
        RecordingVideoToken._cache = null;
        const token = url.substring("/api/recordingVideo/".length);
        assert.deepEqual(RecordingVideoToken.verify(token, await RecordingVideoToken.getSecret(), NOW),
            { maindomain: "nubo0.com", session_id: "s1", start_time: "2026-12-01T10:00:00.000Z", exp: expiresAt });
        // no Redis: check() reports a bad token instead of throwing
        RecordingVideoToken._cache = null;
        RecordingVideoToken.backend = { async set() { throw new Error("down"); }, async get() { return null; } };
        assert.equal(await RecordingVideoToken.check(token), null);
    } finally {
        RecordingVideoToken.backend = saved.backend;
        RecordingVideoToken._cache = saved.cache;
    }
});

// ---------------------------------------------------------------- range

test("parseRange: bounds checked; unsatisfiable ranges; unusable headers ignored", () => {
    assert.equal(recordings.parseRange(undefined, 100), null);
    assert.deepEqual(recordings.parseRange("bytes=0-", 100), { start: 0, end: 99 });
    assert.deepEqual(recordings.parseRange("bytes=10-19", 100), { start: 10, end: 19 });
    assert.deepEqual(recordings.parseRange("bytes=90-500", 100), { start: 90, end: 99 }, "end clamped to the file");
    assert.deepEqual(recordings.parseRange("bytes=-10", 100), { start: 90, end: 99 });
    assert.deepEqual(recordings.parseRange("bytes=-500", 100), { start: 0, end: 99 });
    assert.equal(recordings.parseRange("bytes=100-", 100), "unsatisfiable");
    assert.equal(recordings.parseRange("bytes=150-200", 100), "unsatisfiable");
    assert.equal(recordings.parseRange("bytes=20-10", 100), "unsatisfiable");
    assert.equal(recordings.parseRange("bytes=-0", 100), "unsatisfiable");
    assert.equal(recordings.parseRange("bytes=0-", 0), "unsatisfiable");
    assert.equal(recordings.parseRange("bytes=0-1,5-6", 100), null, "multiple ranges: whole file");
    assert.equal(recordings.parseRange("items=0-5", 100), null);
    assert.equal(recordings.parseRange("bytes=-", 100), null);
});

// ---------------------------------------------------------------- routes

let env;

beforeEach(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-video-"));
    const video = Buffer.alloc(1000);
    for (let i = 0; i < video.length; i++) {
        video[i] = i % 256;
    }
    fs.writeFileSync(path.join(dir, "rec1.mp4"), video);
    env = {
        dir, video, lookups: [],
        saved: { db: Common.db, recordingPath: Common.recording_path, backend: RecordingVideoToken.backend, cache: RecordingVideoToken._cache },
        admin: {
            loginParams: { mainDomain: "nubo0.com" },
            getAdminPermissions: () => JSON.stringify({ "/": "rw" }),
            getEmail: () => "admin@nubo0.com",
        },
    };
    Common.recording_path = dir;
    Common.db = Object.assign({}, Common.db, {
        SessionRecordings: {
            async findOne({ where }) {
                env.lookups.push(where);
                const t = where.start_time instanceof Date ? where.start_time.toISOString() : "";
                if (where.maindomain === "nubo0.com" && where.session_id === "sess-1" && t === "2026-12-01T10:00:00.000Z") {
                    return { file_name: "rec1" };
                }
                return null;
            },
        },
    });
    RecordingVideoToken.backend = fakeRedis();
    RecordingVideoToken._cache = null;
    // the app the way restserver mounts the API: query values copied into params, admin login by header only
    const app = express();
    app.use((req, res, next) => {
        req.params = Object.assign({}, req.query);
        req.nubodata = {};
        if (req.headers.authorization === "OAuth good-admin-token") {
            req.nubodata.adminLogin = env.admin;
        }
        next();
    });
    const handler = (req, res) => {
        Object.assign(req.params, req.query);
        restGet.apiAccess(req, res);
    };
    app.get("/api/:objectType", handler);
    app.get("/api/:objectType/:arg1", handler);
    app.get("/api/:objectType/:arg1/:arg2", handler);
    env.server = http.createServer(app);
    await new Promise((r) => env.server.listen(0, "127.0.0.1", r));
});

afterEach(() => {
    env.server.close();
    Common.db = env.saved.db;
    Common.recording_path = env.saved.recordingPath;
    RecordingVideoToken.backend = env.saved.backend;
    RecordingVideoToken._cache = env.saved.cache;
    fs.rmSync(env.dir, { recursive: true, force: true });
});

function get(p, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: env.server.address().port, path: p, headers }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on("error", reject);
    });
}

const ADMIN = { authorization: "OAuth good-admin-token" };
const REC = `/api/recordings/sess-1/${encodeURIComponent("2026-12-01T10:00:00.000Z")}`;

async function videoUrl() {
    const r = await get(`${REC}?videoUrl=Y`, ADMIN);
    assert.equal(r.status, 200);
    return JSON.parse(r.body.toString());
}

test("GET api/recordings/<s>/<t>?videoUrl=Y: {status 1, url, expiresAt ~1 h}; unknown recording or no login refused", async () => {
    const before = Date.now();
    const body = await videoUrl();
    assert.equal(body.status, 1);
    assert.match(body.url, /^\/api\/recordingVideo\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.ok(body.expiresAt >= before + 3600_000 && body.expiresAt <= Date.now() + 3600_000);
    assert.deepEqual(Object.keys(body).sort(), ["expiresAt", "status", "url"]);
    assert.equal(env.lookups[0].maindomain, "nubo0.com", "looked up in the admin's org");

    const other = await get(`/api/recordings/sess-9/${encodeURIComponent("2026-12-01T10:00:00.000Z")}?videoUrl=Y`, ADMIN);
    assert.deepEqual(JSON.parse(other.body.toString()), { status: 0, message: "Recording not found" });
    const badDate = await get(`/api/recordings/sess-1/not-a-date?videoUrl=Y`, ADMIN);
    assert.equal(JSON.parse(badDate.body.toString()).status, 0);

    assert.equal((await get(`${REC}?videoUrl=Y`)).status, 403, "no admin login");
    env.admin.getAdminPermissions = () => JSON.stringify({ "/profiles": "r" });
    assert.equal((await get(`${REC}?videoUrl=Y`, ADMIN)).status, 403, "same permission as the video GET (/ w)");
});

test("GET /api/recordingVideo/<token>: no login needed; 200 / 206 with Accept-Ranges; 416 out of bounds", async () => {
    const { url } = await videoUrl();
    let r = await get(url);
    assert.equal(r.status, 200);
    assert.equal(r.headers["accept-ranges"], "bytes");
    assert.equal(r.headers["content-type"], "video/mp4");
    assert.ok(r.body.equals(env.video));

    r = await get(url, { range: "bytes=10-19" });
    assert.equal(r.status, 206);
    assert.equal(r.headers["content-range"], "bytes 10-19/1000");
    assert.equal(r.headers["content-length"], "10");
    assert.ok(r.body.equals(env.video.subarray(10, 20)));

    r = await get(url, { range: "bytes=990-5000" });
    assert.equal(r.status, 206);
    assert.equal(r.headers["content-range"], "bytes 990-999/1000");

    r = await get(url, { range: "bytes=1000-" });
    assert.equal(r.status, 416);
    assert.equal(r.headers["content-range"], "bytes */1000");

    r = await get(url, { range: "bytes=50-10" });
    assert.equal(r.status, 416);
});

test("GET /api/recordingVideo/<token>: bad, tampered or expired token -> 403 text; the recording gone -> 404", async () => {
    const { url } = await videoUrl();
    const token = url.substring("/api/recordingVideo/".length);
    const [body, sig] = token.split(".");
    for (const bad of ["nope", `${body}.x${sig.substring(1)}`, `${body}x.${sig}`]) {
        const r = await get(`/api/recordingVideo/${bad}`);
        assert.equal(r.status, 403, bad);
        assert.equal(r.headers["content-type"], "text/plain");
        assert.equal(r.body.toString(), "403 Forbidden\n");
    }
    // expired: signed with the shared secret but exp in the past
    const secret = await RecordingVideoToken.getSecret();
    const expired = RecordingVideoToken.sign(Object.assign({}, PAYLOAD, { exp: Date.now() - 1 }), secret);
    assert.equal((await get(`/api/recordingVideo/${expired}`)).status, 403);
    // a valid token for a recording that no longer exists
    const gone = RecordingVideoToken.sign(Object.assign({}, PAYLOAD, { session_id: "deleted" }), secret);
    assert.equal((await get(`/api/recordingVideo/${gone}`)).status, 404);
    // only GET /api/recordingVideo/<one segment>
    assert.equal((await get(`/api/recordingVideo/${token}/extra`)).status, 404);
    assert.equal((await get(`/api/recordingVideo`)).status, 404);
});

test("the old video GET (admin header) keeps working and gets the same range bounds check", async () => {
    let r = await get(REC, ADMIN);
    assert.equal(r.status, 200);
    assert.equal(r.headers["accept-ranges"], "bytes");
    assert.ok(r.body.equals(env.video));
    r = await get(REC, Object.assign({ range: "bytes=0-9" }, ADMIN));
    assert.equal(r.status, 206);
    assert.equal(r.headers["content-range"], "bytes 0-9/1000");
    r = await get(REC, Object.assign({ range: "bytes=2000-3000" }, ADMIN));
    assert.equal(r.status, 416, "was: a broken Content-Range and a stream error");
    r = await get(`${REC}?download=Y`, ADMIN);
    assert.equal(r.status, 200);
    assert.match(r.headers["content-disposition"], /attachment/);
    assert.equal((await get(`/api/recordings/sess-9/${encodeURIComponent("2026-12-01T10:00:00.000Z")}`, ADMIN)).status, 404);
});

// ---------------------------------------------------------------- login filters

test("login filters: exactly /api/recordingVideo/<token> passes without an admin login; nothing else under /api", async () => {
    const authFilterExcludes = require("../src/authFilterExcludes.js");
    const AuthFilterValidator = require("../src/authFilterValidator.js");
    const savedFE = Common.allowedFE;
    Common.allowedFE = { fe1: "fepass" };
    const validator = new AuthFilterValidator(['WEB_ADMIN_TOKEN', 'LOGINTOKEN', 'SESSID', 'ISADMIN', 'PLATUID', 'CONTROL_PANEL_ID', 'NUBO_SETTINGS_ID', 'FRONTEND_AUTH'],
        authFilterExcludes.getExcludeList(), false);
    const validate = (url, headers = {}) => new Promise((resolve) => {
        const req = {
            url, headers, params: {}, body: {}, nubodata: {},
            path: (u) => u.split("?")[0],
            header: (n) => headers[n],
        };
        validator.validate(req, (err) => resolve(err || null));
    });
    const FE = { "fe-user": "fe1", "fe-pass": "fepass" };
    try {
        assert.equal(await validate("/api/recordingVideo/abc_DEF-123.sig_456", FE), null);
        assert.notEqual(await validate("/api/recordingVideo/abc.sig"), null, "still only through the frontend (fe-user/fe-pass)");
        for (const url of ["/api/recordingVideo/abc/def", "/api/recordingVideo/", "/api/recordingVideo", "/api/recordings/sess-1/2026",
            "/api/recordingVideoX/abc", "/api/RECORDINGVIDEO/abc", "/api/recordingVideo/abc/", "/api/profiles"]) {
            assert.notEqual(await validate(url, FE), null, url);
        }
    } finally {
        Common.allowedFE = savedFE;
    }
});

// ---------------------------------------------------------------- log redaction

test("redactLogUrl: adminLoginToken and entraIdToken values, the recording video token after 8 characters", () => {
    assert.equal(redactLogUrl("/api/recordings/s/t?adminLoginToken=abc123&x=1"), "/api/recordings/s/t?adminLoginToken=[redacted]&x=1");
    assert.equal(redactLogUrl("/api/x?ADMINLOGINTOKEN=abc"), "/api/x?ADMINLOGINTOKEN=[redacted]");
    assert.equal(redactLogUrl("/api/x?admin%4CoginToken=abc"), "/api/x?admin%4CoginToken=[redacted]");
    assert.equal(redactLogUrl("/activate?entraIdToken=eyJ&b=2"), "/activate?entraIdToken=[redacted]&b=2");
    assert.equal(redactLogUrl("/api/recordingVideo/abcdefghijklmnop.signature"), "/api/recordingVideo/abcdefgh...[redacted]");
    assert.equal(redactLogUrl("/api/recordingVideo/abcdefghijk?adminLoginToken=t"), "/api/recordingVideo/abcdefgh...[redacted]?adminLoginToken=[redacted]");
    assert.equal(redactLogUrl("/api/recordings?from=1"), "/api/recordings?from=1");
    assert.equal(redactMessage("bad request GET /api/recordingVideo/abcdefghijklmnop.sig from 1.2.3.4"),
        "bad request GET /api/recordingVideo/abcdefgh...[redacted] from 1.2.3.4");
    assert.equal(redactMessage("url /api/x?adminLoginToken=secret failed"), "url /api/x?adminLoginToken=[redacted] failed");
});

test("access log: the request line is written redacted", () => {
    const accesslog = require("accesslog");
    const saved = accesslog.tokens.r;
    try {
        redactAccessLog(accesslog);
        let written = "";
        const logger = accesslog({ stream: { write: (s) => { written += s; } } });
        const req = { method: "GET", url: "/api/recordings/s/t?adminLoginToken=SECRET", httpVersionMajor: 1, httpVersionMinor: 1,
            headers: {}, connection: { remoteAddress: "127.0.0.1" }, socket: { remoteAddress: "127.0.0.1" } };
        const res = { statusCode: 200, getHeader: () => undefined, end() {} };
        logger(req, res, () => {});
        res.end();
        assert.match(written, /"GET \/api\/recordings\/s\/t\?adminLoginToken=\[redacted\] HTTP\/1\.1" 200/);
        assert.ok(!written.includes("SECRET"));
        written = "";
        req.url = "/api/recordingVideo/abcdefghijklmnopqrstuvwxyz.signature";
        logger(req, res, () => {});
        res.end();
        assert.match(written, /GET \/api\/recordingVideo\/abcdefgh\.\.\.\[redacted\] HTTP/);
    } finally {
        accesslog.tokens.r = saved;
    }
});
