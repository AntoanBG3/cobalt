import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import express from "express";

const TEST_API_KEY = "11111111-2222-4333-8444-555555555555";
const TEST_UA = "wizard-test-bot/1";
const TEST_JWT_SECRET = "0123456789abcdef0123456789abcdef";

let dir;
let apiBase;
let jwt;
let APIKeys;
let createStream;

async function getFreePort() {
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address();
    probe.close();
    await once(probe, "close");
    return port;
}

async function postApi({ headers = {}, body = { url: "https://example.invalid/x" } }) {
    const res = await fetch(`${apiBase}/`, {
        method: "POST",
        headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            ...headers,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
    });
    return {
        status: res.status,
        headers: res.headers,
        body: await res.json(),
    };
}

before(async () => {
    dir = await mkdtemp(join(tmpdir(), "cobalt-hardening-"));

    const keysPath = join(dir, "keys.json");
    await writeFile(keysPath, JSON.stringify({
        [TEST_API_KEY]: {
            name: "test-bot",
            limit: 10,
            ips: ["127.0.0.1", "172.30.0.1"],
            userAgents: [TEST_UA],
        },
    }));

    const fakeFfmpeg = join(dir, "ffmpeg");
    await writeFile(fakeFfmpeg, `#!${process.execPath}
const { writeSync } = require('node:fs');
setTimeout(() => {
    writeSync(3, 'mock-audio-stream');
    process.exit(0);
}, 300);
`, { mode: 0o755 });

    const port = await getFreePort();
    apiBase = `http://127.0.0.1:${port}`;

    process.env.API_URL = `${apiBase}/`;
    process.env.API_PORT = String(port);
    process.env.API_LISTEN_ADDRESS = "127.0.0.1";
    process.env.TURNSTILE_SITEKEY = "test-sitekey";
    process.env.TURNSTILE_SECRET = "test-secret";
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.JWT_EXPIRY = "900";
    process.env.RATELIMIT_WINDOW = "60";
    process.env.RATELIMIT_MAX = "2";
    process.env.GLOBAL_RATELIMIT_WINDOW = "60";
    process.env.GLOBAL_RATELIMIT_MAX = "3";
    process.env.MAX_CONCURRENT_TRANSCODES = "1";
    process.env.API_KEY_URL = `file://${keysPath}`;
    process.env.ACCESS_LOG = "1";
    process.env.FFMPEG_BIN = fakeFfmpeg;

    ({ default: jwt } = await import("../src/security/jwt.js"));
    APIKeys = await import("../src/security/api-keys.js");
    ({ createStream } = await import("../src/stream/manage.js"));
    const { env } = await import("../src/config.js");
    const { runAPI } = await import("../src/core/api.js");

    await runAPI(express, express(), process.cwd(), false);

    // Wait for server and API key file watcher to come up
    for (let i = 0; i < 40; i++) {
        try {
            const res = await fetch(`${apiBase}/`);
            if (res.ok && +env.tunnelPort !== port) break;
        } catch {}
        await sleep(25);
    }
    await sleep(50);
});

after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
});

test("JWT_EXPIRY parses as integer seconds and rejects legacy string exp tokens", () => {
    const now = Math.floor(Date.now() / 1000);
    const issued = jwt.generate("198.51.100.1");
    assert.equal(issued.exp, 898);

    const [, payloadB64] = issued.token.split(".");
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString());
    assert.equal(typeof payload.exp, "number");
    assert.ok(payload.exp >= now + 895 && payload.exp <= now + 905, `unexpected exp: ${payload.exp}`);
    assert.equal(jwt.verify(issued.token, "198.51.100.1"), true);

    // Forge a token matching the pre-fix string-concatenated exp bug
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const sub = createHmac("sha256", TEST_JWT_SECRET).update("198.51.100.1").digest("base64url").slice(0, 8);
    const badPayload = Buffer.from(JSON.stringify({ jti: "legacy01", sub, exp: `${now}3600` })).toString("base64url");
    const sig = createHmac("sha256", TEST_JWT_SECRET).update(`${header}.${badPayload}`).digest("base64url");
    assert.equal(jwt.verify(`${header}.${badPayload}.${sig}`, "198.51.100.1"), false);
});

test("Turnstile session POST / enforces per-IP rate limit across multiple JWTs", async () => {
    const clientIP = "198.51.100.10";
    const token1 = jwt.generate(clientIP).token;
    const token2 = jwt.generate(clientIP).token;
    assert.notEqual(token1, token2);

    const r1 = await postApi({
        headers: { Authorization: `Bearer ${token1}`, "X-Forwarded-For": clientIP },
    });
    assert.equal(r1.status, 400);
    assert.equal(r1.headers.get("ratelimit-remaining"), "1");

    // Second JWT from same IP must share the same rate-limit bucket
    const r2 = await postApi({
        headers: { Authorization: `Bearer ${token2}`, "X-Forwarded-For": clientIP },
    });
    assert.equal(r2.status, 400);
    assert.equal(r2.headers.get("ratelimit-remaining"), "0");

    // Third request (even with first JWT) must be rate-limited
    const r3 = await postApi({
        headers: { Authorization: `Bearer ${token1}`, "X-Forwarded-For": clientIP },
    });
    assert.equal(r3.status, 429);
    assert.equal(r3.body?.error?.code, "error.api.rate_exceeded");
});

test("global limiter caps traffic across distinct IPs while API keys remain exempt and match IPv4-mapped IPv6", async () => {
    // Previous test consumed 2 of 3 global slots (the 3rd was stopped by per-IP limiter first).
    const ip2 = "198.51.100.11";
    const r1 = await postApi({
        headers: { Authorization: `Bearer ${jwt.generate(ip2).token}`, "X-Forwarded-For": ip2 },
    });
    assert.equal(r1.status, 400);

    // Distinct IP now hits the global ceiling (3/min)
    const ip3 = "198.51.100.12";
    const r2 = await postApi({
        headers: { Authorization: `Bearer ${jwt.generate(ip3).token}`, "X-Forwarded-For": ip3 },
    });
    assert.equal(r2.status, 429);
    assert.equal(r2.body?.error?.code, "error.api.rate_exceeded");

    // Direct unit check for IPv4-mapped IPv6 matching IPv4 allowlist
    const fakeReq = (ip) => ({
        ip,
        get(name) {
            const lower = name.toLowerCase();
            if (lower === "authorization") return `Api-Key ${TEST_API_KEY}`;
            if (lower === "user-agent") return TEST_UA;
            return undefined;
        },
    });
    assert.equal(APIKeys.validateAuthorization(fakeReq("::ffff:172.30.0.1")).success, true);
    assert.deepEqual(APIKeys.validateAuthorization(fakeReq("198.51.100.99")), {
        success: false,
        error: "ip_not_allowed",
    });

    // API key request bypasses global public cap and rejects disallowed IPs over HTTP
    const okKey = await postApi({
        headers: {
            Authorization: `Api-Key ${TEST_API_KEY}`,
            "User-Agent": TEST_UA,
        },
    });
    assert.equal(okKey.status, 400);

    const badIpKey = await postApi({
        headers: {
            Authorization: `Api-Key ${TEST_API_KEY}`,
            "User-Agent": TEST_UA,
            "X-Forwarded-For": "198.51.100.99",
        },
    });
    assert.equal(badIpKey.status, 400);
    assert.equal(badIpKey.body?.error?.code, "error.api.auth.key.ip_not_allowed");
});

test("MAX_CONCURRENT_TRANSCODES rejects excess concurrent FFmpeg tunnels and releases slots", async () => {
    const makeAudioTunnel = () => createStream({
        url: "http://127.0.0.1:1/unused.wav",
        service: "soundcloud",
        type: "audio",
        filename: "clip.mp3",
        audioFormat: "mp3",
        audioBitrate: "128",
    });

    const firstPromise = fetch(makeAudioTunnel(), { signal: AbortSignal.timeout(10000) });
    // Let the first request enter the transcode slot
    await sleep(50);

    const second = await fetch(makeAudioTunnel(), { signal: AbortSignal.timeout(10000) });
    assert.equal(second.status, 503);

    const first = await firstPromise;
    assert.equal(first.status, 200);
    assert.equal(await first.text(), "mock-audio-stream");

    // Wait briefly for close/finish release and verify slot is available again
    await sleep(50);
    const third = await fetch(makeAudioTunnel(), { signal: AbortSignal.timeout(10000) });
    assert.equal(third.status, 200);
    assert.equal(await third.text(), "mock-audio-stream");
});
