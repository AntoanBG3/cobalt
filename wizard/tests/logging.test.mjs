// Logs and daily totals (patches 0032-0036). Every API here is a separate process, so that its real output, its
// signals and its restarts can be checked. Providers and Turnstile are replaced inside it: nothing leaves the machine.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import ffmpeg from "ffmpeg-static";
import { Agent, setGlobalDispatcher } from "undici";

const dir = mkdtempSync(join(tmpdir(), "cobalt-logging-"));
const clientIP = "203.0.113.77";
const title = "Zanzibar Quokka Lullaby";
const mediaToken = "sup3rs3cretmediatoken";
const cookie = "sessionid=c00kiecrumbs";
const secrets = [
    title, "Quokka", mediaToken, "c00kiecrumbs", clientIP, "streamable.com", "threads.com", "quokka_fan", "Post1d",
    "/itunnel", "/tunnel?", "t0ken-", "turnst1le-secret", "media-host",
];

const children = new Set();
let source, sourceServer;

before(async () => {
    const generated = spawnSync(ffmpeg, [
        "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:d=2", "-c:a", "aac", "-f", "adts", join(dir, "ok"),
    ]);
    assert.equal(generated.status, 0, generated.stderr?.toString() || String(generated.error));
    const sound = readFileSync(join(dir, "ok"));

    sourceServer = createServer((req, res) => {
        const name = new URL(req.url, "http://fixture").pathname.slice(1);
        if (name === "deny") return res.writeHead(403).end();
        if (name === "junk") return res.end("this is not a media file ".repeat(400));
        if (name === "break") {
            res.writeHead(200, { "content-type": "video/mp4", "content-length": 1e6 });
            res.write(Buffer.alloc(64000));
            return setTimeout(() => res.destroy(), 150);
        }
        if (name === "drip") {
            // a WAV file that never ends
            const header = Buffer.alloc(44);
            header.write("RIFF", 0);
            header.writeUInt32LE(0x7ffffff0, 4);
            header.write("WAVEfmt ", 8);
            header.writeUInt32LE(16, 16);
            header.writeUInt16LE(1, 20);
            header.writeUInt16LE(1, 22);
            header.writeUInt32LE(48000, 24);
            header.writeUInt32LE(96000, 28);
            header.writeUInt16LE(2, 32);
            header.writeUInt16LE(16, 34);
            header.write("data", 36);
            header.writeUInt32LE(0x7fffffc0, 40);
            res.writeHead(200, { "content-type": "audio/wav" });
            res.write(header);
            const timer = setInterval(() => res.write(Buffer.alloc(64000)), 20);
            return res.once("close", () => clearInterval(timer));
        }
        res.writeHead(200, { "content-type": "audio/aac", "content-length": sound.length });
        res.end(req.method === "HEAD" ? undefined : sound);
    });
    sourceServer.listen(0, "127.0.0.1");
    await once(sourceServer, "listening");
    source = `http://127.0.0.1:${sourceServer.address().port}`;
});

after(() => {
    children.forEach(child => child.kill("SIGKILL"));
    sourceServer?.close();
    sourceServer?.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
});

// Runs inside the API process, before its own code.
const preload = `
const nativeFetch = globalThis.fetch;
const { TEST_SOURCE: source, TEST_TITLE: title, TEST_QUERY: query, TEST_COOKIE: cookie, TEST_CLOCK: clock } = process.env;

globalThis.fetch = async (input, init) => {
    const url = new URL(input?.url || input);
    const id = url.pathname.split('/').pop();
    if (url.hostname === 'api.streamable.com') {
        if (id === 'gone') return new Response('', { status: 404 });
        if (id === 'crash') return { status: 200, json: async () => ({
            title,
            get files() {
                throw new TypeError('Cannot parse https://media-host.example/v/' + id + '?' + query
                    + ' of "' + title + '" for ${clientIP} Cookie: ' + cookie);
            },
        }) };
        if (id === 'slow') await new Promise(resolve => setTimeout(resolve, 1000));
        return Response.json({ title, files: { mp4: { url: source + '/' + id + '?' + query, width: 10, height: 10 } } });
    }
    if (url.hostname === 'i.instagram.com') return Response.json({ status: 'fail' }, { status: 400 });
    if (url.hostname === 'www.instagram.com') {
        const username = url.searchParams.get('username');
        if (username === 'quokka_crash') return { ok: true, json: async () => ({ data: { user: {
            get hd_profile_pic_url_info() { throw new TypeError('No picture of ' + username + ' at ' + url); },
        } } }) };
        if (username !== 'quokka_fan') return new Response('<html>Log in</html>', { status: 404 });
        return Response.json({ data: { user: {
            id: '99887766', username, profile_pic_url_hd: source + '/deny?' + query,
        } } });
    }
    if (url.hostname === 'www.threads.com') {
        throw new TypeError('fetch failed for ' + url, { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) });
    }
    if (url.hostname === 'challenges.cloudflare.com') {
        const { response } = JSON.parse(init.body);
        if (response === 't0ken-network') {
            throw new TypeError('fetch failed ' + init.body, { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) });
        }
        if (response === 't0ken-outage') return new Response('<html>Bad gateway</html>', { status: 502 });
        if (response === 't0ken-good') return Response.json({ success: true });
        return Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
    }
    if (url.hostname !== '127.0.0.1') throw new Error('unexpected live network request');
    return nativeFetch(input, init);
};

if (clock) {
    // The clock stands just before midnight until the API is up, then runs.
    const RealDate = Date;
    let startedAt;
    const now = () => +clock + (startedAt ? RealDate.now() - startedAt : 0);
    globalThis.Date = class extends RealDate {
        constructor(...args) { args.length ? super(...args) : super(now()); }
        static now() { return now(); }
    };
    const { log } = console;
    console.log = (...args) => {
        if (String(args[0]).includes('internal tunnel handler')) startedAt = RealDate.now();
        log(...args);
    };
}
`;

const getFreePort = async () => {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address();
    probe.close();
    await once(probe, "close");
    return port;
};

const collect = (child) => {
    const lines = [];
    for (const stream of [child.stdout, child.stderr]) {
        let rest = "";
        stream.setEncoding("utf8").on("data", chunk => {
            const parts = (rest + chunk).split("\n");
            rest = parts.pop();
            lines.push(...parts);
        });
    }
    return lines;
};

const until = async (check, what) => {
    for (const deadline = Date.now() + 20000; Date.now() < deadline; await sleep(20)) {
        const value = await check();
        if (value) return value;
    }
    assert.fail(`timed out waiting for ${what}`);
};

async function startAPI(env = {}) {
    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(preload)}`, "src/cobalt.js",
    ], {
        env: {
            PATH: process.env.PATH, HOME: process.env.HOME,
            API_URL: `${base}/`, API_PORT: String(port), API_LISTEN_ADDRESS: "127.0.0.1",
            RATELIMIT_MAX: "200", TUNNEL_RATELIMIT_MAX: "200",
            TEST_SOURCE: source, TEST_TITLE: title, TEST_QUERY: `token=${mediaToken}`, TEST_COOKIE: cookie,
            ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    const exited = once(child, "exit").finally(() => children.delete(child));
    const output = collect(child);
    await until(() => output.some(line => line.includes("internal tunnel handler")), "the API to start");
    await until(() => fetch(base).then(r => r.ok, () => false), "the API to answer");
    const startup = output.splice(0);

    const headers = { "X-Forwarded-For": clientIP, Cookie: cookie };
    const api = {
        output, startup,
        get: (url, options) => fetch(url.startsWith("/") ? base + url : url, {
            headers, signal: AbortSignal.timeout(15000), ...options,
        }),
        resolve: async (url, body, options) => {
            const res = await api.get("/", {
                method: "POST",
                headers: { ...headers, Accept: "application/json", "Content-Type": "application/json" },
                body: JSON.stringify({ url, ...body }),
                ...options,
            });
            return { status: res.status, body: await res.json() };
        },
        video: (id, body, options) => api.resolve(`https://streamable.com/${id}`, body, options),
        tunnel: async (id, body) => {
            const result = await api.video(id, body);
            assert.equal(result.body.status, "tunnel", JSON.stringify(result.body));
            return result.body.url;
        },
        lines: tag => output.filter(line => line.startsWith(`[${tag}] `)),
        line: (tag, pattern = /./) =>
            until(() => api.lines(tag).find(line => pattern.test(line)), `[${tag}] ${pattern}\n${output.join("\n")}`),
        stop: async (signal = "SIGTERM") => {
            child.kill(signal);
            return await exited;
        },
    };
    return api;
}

const audio = { downloadMode: "audio", audioFormat: "wav" };
const proxied = { alwaysProxy: true };
const requestOf = line => line.match(/ req=([\da-f]{8})\b/)?.[1];
const totalsOf = line => JSON.parse(line.slice(line.indexOf("{")));
const plain = value => JSON.parse(JSON.stringify(value));

const assertClean = (text, extra = []) => {
    text = [text].flat().join("\n");
    for (const secret of [...secrets, ...extra]) {
        assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `"${secret}" was logged:\n${text}`);
    }
    assert.doesNotMatch(text, /https?:|127\.0\.0\.1|[?&]\w+=/);
};

// Reads a little of a download and leaves.
const startAndCancel = async (api, url) => {
    const controller = new AbortController();
    const res = await api.get(url, { signal: controller.signal });
    assert.equal(res.status, 200);
    await res.body.getReader().read();
    controller.abort();
};

test("the access log has one line per request, with its old fields first", async () => {
    const api = await startAPI({ ACCESS_LOG: "1" });
    const url = await api.tunnel("ok", proxied);
    await (await api.get(url)).arrayBuffer();
    await api.get(`/https://streamable.com/ok?token=${mediaToken}`, { redirect: "manual" });
    await startAndCancel(api, await api.tunnel("drip", audio));
    await api.line("access", /done=cancelled/);
    await sleep(200);

    const format = /^\[access\] \d{4}-\d\d-\d\dT[\d:.]+Z (GET|POST) \S+ \d{3} \d+ms ip=[\w-]{8} auth=none( svc=\S+)?( err=\S+)? done=(yes|failed|cancelled) req=[\da-f]{8}$/;
    const lines = api.lines("access");
    lines.forEach(line => assert.match(line, format));
    assert.deepEqual(
        lines.map(line => line.split(" ").slice(2, 5).join(" ") + line.match(/ done=\w+/)[0]),
        [
            "POST / 200 done=yes", "GET /tunnel 200 done=yes", "GET /* 302 done=yes",
            "POST / 200 done=yes", "GET /tunnel 200 done=cancelled",
        ]
    );
    // the address is no longer readable once a client is gone
    assert.equal(new Set(lines.map(line => line.match(/ip=\S+/)[0])).size, 1);
    assert.equal(new Set(lines.map(requestOf)).size, lines.length);
    assertClean(api.output, [...new URL(url).searchParams.values()]);
    await api.stop();
});

test("failed services are logged with a cleaned reason", async () => {
    const api = await startAPI({ ACCESS_LOG: "1" });
    const crash = await api.video("crash");
    assert.equal(crash.body.error.code, "error.api.fetch.critical");
    const line = await api.line("service", /stage=crash/);
    assert.match(line, / svc=streamable .*name=TypeError msg="Cannot parse <url>/);
    const access = await api.line("access", /fetch\.critical/);
    assert.equal(requestOf(line), requestOf(access));

    await api.video("gone");
    assert.match(await api.line("service", /stage=extract/), / svc=streamable .*mode=auto err=fetch\.empty$/);

    await api.resolve("https://www.threads.com/@quokka_fan/post/Post1d", {});
    assert.match(await api.line("service", /stage=page/), / svc=threads .*code=ECONNRESET/);
    assert.match(await api.line("service", /svc=threads stage=extract/), /err=fetch\.fail$/);
    assertClean(api.output);
    await api.stop();
});

test("Instagram profile pictures are logged and counted without the username", async () => {
    const api = await startAPI({ ACCESS_LOG: "1" });
    const profile = username => api.resolve(`https://www.instagram.com/${username}/?igsh=${mediaToken}`, {});

    const found = await profile("quokka_fan");
    assert.equal(found.body.filename, "instagram_quokka_fan_profile.jpg");
    assert.equal((await api.get(found.body.url)).status, 403);
    assert.match(await api.line("stream", /stage=media/), / svc=instagram stage=media status=403$/);
    assert.match(await api.line("stream", /stage=proxy/), / svc=instagram stage=proxy status=403$/);

    assert.equal((await profile("quokka_gone")).body.error.code, "error.api.fetch.empty");
    assert.match(await api.line("service", /stage=extract/), / svc=instagram .*err=fetch\.empty$/);
    assert.equal((await profile("quokka_crash")).body.error.code, "error.api.fetch.critical");
    assert.match(await api.line("service", /stage=crash/), / svc=instagram .*name=TypeError msg="No picture of <hidden> at <url>"$/);
    assert.equal((await profile("explore")).body.error.code, "error.api.link.unsupported");

    await until(() => api.lines("access").length === 5, "5 access lines");
    api.lines("access").forEach(line => assert.match(line, / svc=instagram .*done=yes/));
    await api.stop();
    const { requests, downloads } = totalsOf(api.lines("totals")[0]);
    assert.deepEqual(requests, { instagram: { ok: 1, error: 3 } });
    assert.deepEqual(downloads, { instagram: { error: 1 } });
    assertClean(api.output, ["quokka_gone", "quokka_crash", "explore", "igsh", "profile"]);
});

test("an FFmpeg failure is logged, a cancelled conversion is not", async () => {
    const api = await startAPI({ ACCESS_LOG: "1" });
    await startAndCancel(api, await api.tunnel("drip", audio));
    await api.line("access", /\/tunnel .*done=cancelled/);
    await sleep(300);
    assert.deepEqual(api.lines("ffmpeg"), []);

    const url = await api.tunnel("junk", audio);
    assert.equal((await api.get(url)).status, 500);
    const line = await api.line("ffmpeg");
    assert.match(line, / svc=streamable type=audio exit=[1-9]\d* ms=\d+ msg=".*Invalid data/);
    assert.equal(requestOf(line), requestOf(await api.line("access", /\/tunnel 500 .*done=yes/)));
    assertClean(api.output, [...new URL(url).searchParams.values()]);
    await api.stop();
});

test("only a small, cleaned end of FFmpeg's error output is kept", async () => {
    // Prints its arguments, which hold the tunnel URL and the title, then starts a download and fails.
    const fake = join(dir, "ffmpeg");
    writeFileSync(fake, `#!${process.execPath}
const { writeSync } = require('node:fs');
writeSync(2, 'noise '.repeat(200000) + '\\n');
writeSync(2, process.argv.join(' ') + ' Cookie: ${cookie}\\n');
writeSync(2, 'Title: ${title} token=${mediaToken}\\nConversion failed!\\n');
writeSync(3, 'partial output');
setTimeout(() => process.exit(3), 300);
`, { mode: 0o755 });
    const api = await startAPI({ ACCESS_LOG: "1", FFMPEG_BIN: fake });
    const res = await api.get(await api.tunnel("ok", audio));
    await assert.rejects(res.arrayBuffer());
    const line = await api.line("ffmpeg");
    assert.match(line, / exit=3 .*Conversion failed!"$/);
    assert.ok(line.length < 900, `${line.length} characters`);
    assert.ok(Number(line.match(/ ms=(\d+)/)[1]) >= 250);
    await api.line("access", /\/tunnel 200 .*done=failed/);
    assertClean(api.output);
    await api.stop();
});

test("failed media requests are logged with their stage and status", async () => {
    const api = await startAPI({ ACCESS_LOG: "1" });
    assert.equal((await api.get(await api.tunnel("deny", proxied))).status, 403);
    assert.match(await api.line("stream", /stage=media/), / svc=streamable stage=media status=403$/);
    assert.match(await api.line("stream", /stage=proxy/), / svc=streamable stage=proxy status=403$/);

    api.output.length = 0;
    await assert.rejects((await api.get(await api.tunnel("break", proxied))).arrayBuffer());
    const line = await api.line("stream", /stage=proxy/);
    assert.match(line, / status=200 name=\w+/);
    assert.equal(requestOf(line), requestOf(await api.line("access", /\/tunnel 200 .*done=failed/)));
    await api.line("stream", /stage=media status=200 name=/);

    api.output.length = 0;
    await startAndCancel(api, await api.tunnel("drip", proxied));
    await api.line("access", /done=cancelled/);
    await sleep(300);
    assert.deepEqual(api.lines("stream"), []);
    assertClean(api.output);
    await api.stop();
});

test("chunked media and size probes are logged, once per download", async t => {
    Object.assign(process.env, { API_URL: "http://127.0.0.1:9000/", ACCESS_LOG: "1" });
    // the API does the same when it starts
    setGlobalDispatcher(new Agent());
    const { setupTunnelHandler } = await import("./src/core/itunnel.js");
    const { createInternalStream, getInternalTunnelFromURL } = await import("./src/stream/manage.js");
    const { probeInternalTunnel } = await import("./src/stream/internal.js");
    const lines = [];
    t.mock.method(console, "log", line => lines.push(line));
    const server = await setupTunnelHandler();
    t.after(() => server.close());
    lines.length = 0;

    const url = createInternalStream(`${source}/deny?token=${mediaToken}`, { service: "vk" });
    assert.equal((await fetch(url)).status, 500);
    assert.match(lines.join("\n"), /^\[stream\] \S+ svc=vk stage=chunk-head status=403\b.*$/);

    lines.length = 0;
    const segment = getInternalTunnelFromURL(
        createInternalStream(`${source}/deny?token=${mediaToken}`, { service: "bsky", controller: new AbortController() })
    );
    for (let i = 0; i < 3; i++) assert.equal(await probeInternalTunnel({ ...segment, isHLS: false }), undefined);
    assert.equal(lines.length, 1);
    assert.match(lines[0], / svc=bsky stage=size-probe status=403 /);

    lines.length = 0;
    const stopped = AbortSignal.abort();
    await probeInternalTunnel({ ...segment, controller: new AbortController() }, stopped);
    assert.deepEqual(lines, []);
});

test("a Turnstile outage is told apart from a rejected token", async () => {
    const api = await startAPI({
        ACCESS_LOG: "1", TURNSTILE_SITEKEY: "sitekey", TURNSTILE_SECRET: "turnst1le-secret",
        JWT_SECRET: "0123456789abcdef0123456789abcdef", SESSION_RATELIMIT_MAX: "50",
    });
    const session = async token => {
        const res = await api.get("/session", {
            method: "POST", headers: { "cf-turnstile-response": token, "X-Forwarded-For": clientIP },
        });
        return (await res.json()).error?.code;
    };

    for (const [token, reason, code] of [
        ["t0ken-bad", /reason=rejected codes=invalid-input-response$/, "invalid"],
        ["t0ken-network", /reason=unreachable name=TypeError code=ECONNREFUSED/, "unreachable"],
        ["t0ken-outage", /status=502 reason=unreachable name=SyntaxError/, "unreachable"],
    ]) {
        api.output.length = 0;
        assert.equal(await session(token), "error.api.auth.turnstile.invalid");
        assert.match(await api.line("auth"), reason);
        await api.line("access", new RegExp(`/session 400 .* err=error\\.api\\.auth\\.turnstile\\.${code} `));
        assertClean(api.output);
    }

    api.output.length = 0;
    assert.equal(await session("t0ken-good"), undefined);
    await api.line("access", /\/session 200/);
    assert.deepEqual(api.lines("auth"), []);
    await api.stop();
});

test("messages are cleaned of links, tokens, quotes and addresses", async () => {
    Object.assign(process.env, { API_URL: "http://127.0.0.1:9000/" });
    const { cleanMessage, describeError } = await import("./src/misc/event-log.js");
    for (const [message, expected] of [
        ["Failed to parse URL from https://a.example/x?y=1", "Failed to parse URL from <url>"],
        ["open https:\\/\\/a.example\\/x failed", "open <url> failed"],
        ["bad link www.example.com/@someone/1", "bad link <url>"],
        ["getaddrinfo ENOTFOUND someone.example.com", "getaddrinfo ENOTFOUND <host>"],
        ["connect ECONNREFUSED 203.0.113.9:443", "connect ECONNREFUSED <ip>"],
        ["connect ECONNREFUSED 2001:db8::1:443", "connect ECONNREFUSED <ip>"],
        ["connect ECONNREFUSED ::1:443", "connect ECONNREFUSED <ip>"],
        [`Unexpected token '<', "<h1>My "own" title" is not valid JSON`, "Unexpected token <quoted>, <quoted> is not valid JSON"],
        ["Cannot read properties of undefined (reading 'files')", "Cannot read properties of undefined (reading files)"],
        ["denied, Authorization: Bearer abc", "denied, Authorization: <hidden>"],
        ["token V1StGXR8_Z5jdHi6B-myT expired", "token <id> expired"],
        ["signature=abc", "signature=<hidden>"],
        ["at 00:01:02 it ended", "at 00:01:02 it ended"],
    ]) {
        assert.equal(cleanMessage(message), expected);
    }
    assert.equal(cleanMessage("no Some Title (2) here", [{ title: "some title (2)" }]), "no <hidden> here");
    assert.ok(cleanMessage("long text ".repeat(1000)).length < 210);
    assert.deepEqual(describeError("plain text"), { name: "string", code: undefined, msg: "plain text" });
    assert.deepEqual(describeError({ get message() { throw 1; } }), { name: "unreadable" });
});

test("daily totals count by service and outcome, and go on after a restart", async () => {
    const file = join(dir, "restart", "totals.json");
    mkdirSync(join(dir, "restart"));
    const env = { DAILY_TOTALS_FILE: file, RATELIMIT_MAX: "7" };

    let api = await startAPI(env);
    await (await api.get(await api.tunnel("ok", proxied))).arrayBuffer();
    assert.equal((await api.get(await api.tunnel("junk", audio))).status, 500);
    await assert.rejects((await api.get(await api.tunnel("break", proxied))).arrayBuffer());
    await startAndCancel(api, await api.tunnel("drip", audio));
    await api.video("gone");
    await api.video("crash");
    await assert.rejects(api.video("slow", {}, { signal: AbortSignal.timeout(300) }));
    assert.equal((await api.video("ok")).status, 429);
    await api.get(`/https://streamable.com/ok`, { redirect: "manual" });
    await api.get("/nothing.ico");
    await sleep(300);
    assert.deepEqual(await api.stop(), [143, null]);

    assert.equal(api.output.length, 1, api.output.join("\n"));
    const first = totalsOf(api.output[0]);
    const { day, since, requestMs, downloadMs, ...counts } = first;
    assert.equal(day, new Date().toISOString().slice(0, 10));
    assert.ok(Date.parse(since) <= Date.now());
    assert.ok(requestMs > 0 && downloadMs > 0);
    assert.deepEqual(counts, {
        final: false,
        rateLimited: 1,
        cancelledDownloads: 1,
        ffmpegFailures: 1,
        requests: { streamable: { ok: 4, error: 2, cancelled: 1 }, none: { error: 1 } },
        downloads: { streamable: { ok: 1, error: 2, cancelled: 1 } },
        errors: {
            "http.500": 1, "error.tunnel.interrupted": 1, "error.api.fetch.empty": 1,
            "error.api.fetch.critical": 1, "error.api.rate_exceeded": 1,
        },
    });
    const stored = readFileSync(file, "utf8");
    assert.deepEqual({ day, ...JSON.parse(stored).days[day] }, first);
    assert.ok(!existsSync(`${file}.tmp`));
    assertClean([...api.output, stored]);

    // nothing is added by a restart itself
    api = await startAPI(env);
    await api.stop();
    assert.deepEqual(totalsOf(api.lines("totals")[0]), first);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).days[day], JSON.parse(stored).days[day]);

    api = await startAPI(env);
    await api.video("gone");
    await api.stop("SIGINT");
    const last = totalsOf(api.lines("totals")[0]);
    assert.deepEqual(last.requests.streamable, { ok: 4, error: 3, cancelled: 1 });
    assert.equal(last.errors["error.api.fetch.empty"], 2);
    assert.deepEqual(last.downloads, first.downloads);
    assert.equal(last.since, since);
});

test("a stop waits for a running download and counts it", async () => {
    const api = await startAPI();
    const answer = api.video("slow");
    await sleep(300);
    const exit = api.stop();
    assert.equal((await answer).status, 200);
    assert.deepEqual(await exit, [143, null]);
    assert.deepEqual(totalsOf(api.lines("totals")[0]).requests, { streamable: { ok: 1 } });
});

test("the summary is written at midnight UTC", async () => {
    const api = await startAPI({ TEST_CLOCK: String(Date.parse("2031-03-04T23:59:59Z")) });
    const line = totalsOf(await api.line("totals"));
    assert.equal(line.day, "2031-03-04");
    assert.equal(line.final, true);
    await api.video("gone");
    await api.stop();
    assert.equal(api.lines("totals").length, 2);
    const next = totalsOf(api.lines("totals")[1]);
    assert.equal(next.day, "2031-03-05");
    assert.equal(next.final, false);
    assert.deepEqual(next.requests, { streamable: { error: 1 } });
});

test("ACCESS_LOG and DAILY_TOTALS switch everything off", async () => {
    const file = join(dir, "off.json");
    const api = await startAPI({ DAILY_TOTALS: "0", DAILY_TOTALS_FILE: file });
    await api.video("crash");
    assert.equal((await api.get(await api.tunnel("junk", audio))).status, 500);
    assert.equal((await api.get(await api.tunnel("deny", proxied))).status, 403);
    assert.deepEqual(await api.stop(), [null, "SIGTERM"]);
    assert.deepEqual(api.output, []);
    assert.ok(!existsSync(file));

    // without the switch, totals are on and the other logs stay off
    const standard = await startAPI();
    await standard.video("crash");
    assert.deepEqual(await standard.stop(), [143, null]);
    assert.equal(standard.output.length, 1);
    assert.equal(standard.lines("totals").length, 1);
});

test("a totals file that cannot be used never stops a download", async () => {
    const foreign = join(dir, "cookies.json");
    writeFileSync(foreign, '{"instagram":["sessionid=keep-me"]}');
    for (const file of [join(dir, "missing", "totals.json"), foreign]) {
        const api = await startAPI({ DAILY_TOTALS_FILE: file });
        assert.equal((await api.get(await api.tunnel("ok", proxied))).status, 200);
        await api.stop();
        assert.ok([...api.startup, ...api.output].some(
            line => /^\[totals\] could not (read|save) the daily totals file \(\w+\)$/.test(line)
        ));
        assertClean(api.output, [dir]);
        const summaries = api.lines("totals").filter(line => line.includes("{"));
        assert.equal(summaries.length, 1);
        assert.deepEqual(totalsOf(summaries[0]).requests, { streamable: { ok: 1 } });
    }
    assert.equal(readFileSync(foreign, "utf8"), '{"instagram":["sessionid=keep-me"]}');
});

test("stored days are closed once, kept for 90 days and hold only counters", async t => {
    Object.assign(process.env, { API_URL: "http://127.0.0.1:9000/" });
    const { DailyTotals } = await import("./src/misc/daily-totals.js");
    const lines = [];
    t.mock.method(console, "log", line => lines.push(line));
    const file = join(dir, "days.json");
    let time = Date.parse("2031-01-01T12:00:00Z");
    const open = () => new DailyTotals({ file, now: () => time });

    let totals = open();
    totals.apply({ type: "end", kind: "requests", service: "constructor", outcome: "ok", ms: 5 });
    totals.apply({ type: "end", kind: "requests", service: "https://a.example/?x", outcome: "error", code: title, ms: 5 });
    totals.save();
    assert.deepEqual(plain(totals.today().requests), { constructor: { ok: 1 }, other: { error: 1 } });
    assert.deepEqual(plain(totals.today().errors), { other: 1 });

    // the process was not running at midnight
    time += 24 * 60 * 60 * 1000;
    totals = open();
    assert.equal(lines.length, 1);
    assert.deepEqual([totalsOf(lines[0]).day, totalsOf(lines[0]).final], ["2031-01-01", true]);
    totals.save();
    open();
    assert.equal(lines.length, 1, "a closed day must not be printed again");

    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.days["2031-01-02"].url = "https://a.example/";
    stored.days["2099-01-01"] = stored.days["2031-01-02"];
    writeFileSync(file, JSON.stringify(stored));
    totals = open();
    assert.ok(!("url" in totals.today()));
    assert.equal(totals.days["2099-01-01"], undefined);

    for (let i = 0; i < 120; i++) {
        time += 24 * 60 * 60 * 1000;
        totals.today();
    }
    assert.equal(Object.keys(totals.days).length, 90);
});

test("the processes of a cluster share one set of totals", async () => {
    const script = join(dir, "cluster.mjs");
    const file = join(dir, "cluster.json");
    const module = pathToFileURL(join(process.cwd(), "src/misc/daily-totals.js"));
    writeFileSync(script, `
import cluster from "node:cluster";
import { countFFmpegFailure, startDailyTotals } from "${module}";
const worker = cluster.isPrimary && cluster.fork();
startDailyTotals(process.env.DAILY_TOTALS_FILE);
countFFmpegFailure();
setInterval(() => {}, 1000); // stands in for the HTTP server
if (worker) worker.on("exit", () => process.kill(process.pid, "SIGTERM"));
else { countFFmpegFailure(); setTimeout(() => process.exit(0), 300); }
`);
    const child = spawn(process.execPath, [script], {
        env: {
            PATH: process.env.PATH, API_URL: "http://127.0.0.1:9000/", DAILY_TOTALS_FILE: file,
            API_INSTANCE_COUNT: "2", API_REDIS_URL: "redis://127.0.0.1:1",
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    const output = collect(child);
    const [code] = await once(child, "close");
    children.delete(child);
    assert.equal(code, 143, output.join("\n"));
    assert.equal(output.length, 1, output.join("\n"));
    assert.equal(totalsOf(output[0]).ffmpegFailures, 3);
    assert.equal(Object.values(JSON.parse(readFileSync(file, "utf8")).days)[0].ffmpegFailures, 3);
});

test("invalid tunnel requests log an error code and startup emits no rate-limit deprecation warning", async () => {
    const api = await startAPI({ ACCESS_LOG: "1", DAILY_TOTALS: "0" });
    assert.ok(!api.startup.some(line => line.includes("WRN_ERL_DEPRECATED_DEFAULT_EXPORT")), api.startup.join("\n"));

    assert.equal((await api.get("/tunnel")).status, 400);
    await api.line("access", /GET \/tunnel 400 .*err=error\.api\.tunnel\.invalid_query\b/);

    const badSig = `/tunnel?id=${"a".repeat(21)}&exp=${"1".repeat(13)}&sig=${"b".repeat(43)}&sec=${"c".repeat(43)}&iv=${"d".repeat(22)}`;
    assert.equal((await api.get(badSig)).status, 401);
    await api.line("access", /GET \/tunnel 401 .*err=error\.api\.tunnel\.invalid_signature\b/);
    await api.stop();
});
