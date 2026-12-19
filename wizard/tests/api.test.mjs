import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import express from "express";
import ffmpeg from "ffmpeg-static";
import { Innertube } from "youtubei.js";
import { request } from "undici";

const api = "http://127.0.0.1:9900";
const nativeFetch = globalThis.fetch;
const caption = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nA fixture &amp; a check\n";
const media = Buffer.alloc(8000021, 42);
const aac = mkdtempSync(join(tmpdir(), "cobalt-hls-"));
let source, env, createStream, createInternalStream, probeInternalTunnel, chooseSoundcloud;
const instagramGraphQL = [];
const redditAuthHeaders = [];
const tiktokCookies = [];
const twitchGqlBodies = [];

const get = (url, options) => nativeFetch(url, { signal: AbortSignal.timeout(15000), ...options });
const submit = async (url, data) => {
    const res = await get(api, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ url, ...data }),
    });
    return { status: res.status, body: await res.json() };
};

before(async () => {
    const generated = spawnSync(ffmpeg, [
        "-v", "error", "-f", "lavfi", "-i", "sine=frequency=1000",
        "-t", "2", "-c:a", "aac", "-f", "hls", join(aac, "audio.m3u8"),
    ]);
    assert.equal(generated.status, 0, generated.stderr?.toString() || String(generated.error));

    const generatedWebm = spawnSync(ffmpeg, [
        "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440",
        "-t", "3", "-c:a", "libopus", "-b:a", "96k", join(aac, "audio.webm"),
    ]);
    assert.equal(generatedWebm.status, 0, generatedWebm.stderr?.toString() || String(generatedWebm.error));

    const generatedMp4 = spawnSync(ffmpeg, [
        "-v", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=3:r=10",
        "-f", "lavfi", "-i", "sine=frequency=880:d=3",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
        "-movflags", "+faststart", join(aac, "clip.mp4"),
    ]);
    assert.equal(generatedMp4.status, 0, generatedMp4.stderr?.toString() || String(generatedMp4.error));

    const sourceServer = createServer((req, res) => {
        const url = new URL(req.url, "http://fixture");
        switch (url.pathname) {
            case "/audio.m3u8":
                res.setHeader("content-type", "application/vnd.apple.mpegurl");
                return res.end(readFileSync(join(aac, "audio.m3u8")));
            case "/audio0.ts": {
                const bytes = readFileSync(join(aac, "audio0.ts"));
                res.setHeader("content-length", bytes.length);
                return res.end(bytes);
            }
            case "/audio.webm": {
                const bytes = readFileSync(join(aac, "audio.webm"));
                res.setHeader("content-type", "audio/webm");
                res.setHeader("content-length", bytes.length);
                return res.end(req.method === "HEAD" ? undefined : bytes);
            }
            case "/clip.mp4": {
                const bytes = readFileSync(join(aac, "clip.mp4"));
                res.setHeader("content-type", "video/mp4");
                res.setHeader("content-length", bytes.length);
                return res.end(req.method === "HEAD" ? undefined : bytes);
            }
            case "/dm-silent.m3u8":
                res.setHeader("content-type", "application/vnd.apple.mpegurl");
                return res.end(
                    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS=\"avc1.640028\"\nvideo.m3u8\n"
                );
            case "/video.mp4":
                res.setHeader("content-type", "video/mp4");
                if (req.method === "HEAD" || !req.headers.range) {
                    res.setHeader("content-length", media.length);
                    return res.end(req.method === "HEAD" ? undefined : media);
                } else {
                    const [, start, end] = req.headers.range.match(/^bytes=(\d+)-(\d+)$/);
                    const part = media.subarray(Number(start), Number(end) + 1);
                    res.writeHead(206, {
                        "content-length": part.length,
                        "content-range": "bytes " + start + "-" + end + "/" + media.length,
                    });
                    return res.end(part);
                }
            case "/empty":
                res.setHeader("content-length", "0");
                return res.end();
            case "/403":
                res.writeHead(403);
                return res.end();
            case "/probe-rejected.m3u8":
                res.setHeader("content-type", "application/vnd.apple.mpegurl");
                return res.end("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n403\n#EXT-X-ENDLIST\n");
            case "/rejected-range":
                if (req.method === "HEAD") {
                    res.setHeader("content-length", media.length);
                    return res.end();
                }
                res.writeHead(403);
                return res.end();
            case "/wrong-type.m3u8":
                res.writeHead(206, {
                    "content-type": "application/octet-stream",
                    "content-range": "bytes 0-59/60",
                    "etag": '"old-etag"',
                });
                return res.end("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nhttps://example.com/video.mp4\n#EXT-X-ENDLIST\n");
            case "/caption.vtt":
                res.setHeader("content-type", "text/vtt");
                return res.end(caption);
            case "/image.jpg":
                res.setHeader("content-type", "image/jpeg");
                return res.end("fixture-image");
            default:
                res.writeHead(404);
                return res.end();
        }
    });
    await new Promise(resolve => sourceServer.listen(0, resolve));
    source = "http://127.0.0.1:" + sourceServer.address().port;

    globalThis.fetch = async (input, init) => {
        const url = new URL(input?.url || input);
        if (url.hostname === "i.instagram.com") {
            if (url.pathname === "/api/v1/oembed/")
                return Response.json({}, { status: 400 });
            if (url.pathname.startsWith("/api/v1/users/") && url.pathname.endsWith("/info/"))
                return Response.json({ status: "fail" }, { status: 400 });
        }
        if (url.hostname === "www.instagram.com") {
            if (url.pathname === "/") return new Response('"dtsg":{"token":"fixture-dtsg"}');
            if (url.pathname === "/api/v1/users/web_profile_info/") {
                const username = url.searchParams.get("username");
                if (username === "hd.user") {
                    return Response.json({
                        data: {
                            user: {
                                id: "334455",
                                username: "hd.user",
                                profile_pic_url_hd: source + "/small.jpg",
                            },
                        },
                    });
                }
                return Response.json({ message: "ig_business_category_subvertical has been deleted" }, { status: 400 });
            }
            if (url.pathname === "/api/v1/users/334455/info/") {
                return Response.json({
                    user: {
                        hd_profile_pic_url_info: { width: 1080, height: 1080, url: source + "/image.jpg" },
                        hd_profile_pic_versions: [{ width: 320, height: 320, url: source + "/small.jpg" }],
                    },
                });
            }
            if (url.pathname === "/api/v1/users/667788/info/") {
                return Response.json({ status: "fail" }, { status: 400 });
            }
            if (url.pathname === "/bizacct/") {
                return new Response('<html><script>{"profile_id":"998877"}</script></html>');
            }
            if (url.pathname === "/htmlonly/") {
                return new Response(
                    `<html><script>{"xig_user_by_username":{"pk":"667788","username":"htmlonly","profile_pic_url":${JSON.stringify(source + "/image.jpg")}}}</script></html>`
                );
            }
            if (url.pathname === "/api/graphql/") {
                const body = String(init?.body || "");
                if (body.includes("highlight%3A179000111") || body.includes("highlight:179000111")) {
                    return Response.json({
                        data: {
                            xdt_api__v1__feed__reels_media: {
                                reels_media: [{
                                    id: "highlight:179000111",
                                    items: [
                                        {
                                            pk: "h1",
                                            image_versions2: { candidates: [
                                                { width: 320, height: 320, url: source + "/small.jpg" },
                                                { width: 1080, height: 1920, url: source + "/image.jpg" },
                                            ] }
                                        },
                                        {
                                            pk: "h2",
                                            image_versions2: { candidates: [{ width: 720, height: 1280, url: source + "/image.jpg" }] },
                                            video_versions: [{ width: 1080, height: 1920, url: source + "/clip.mp4" }],
                                        },
                                    ],
                                }],
                            },
                        },
                    });
                }
                return Response.json({
                    data: {
                        xdt_api__v1__feed__reels_media: {
                            reels_media: [{
                                id: "998877",
                                items: [{
                                    pk: "555666",
                                    image_versions2: { candidates: [
                                        { width: 480, height: 480, url: source + "/small.jpg" },
                                        { width: 1440, height: 2560, url: source + "/image.jpg" },
                                    ] },
                                }],
                            }],
                        },
                    },
                });
            }
            if (url.pathname.endsWith("/embed/captioned/")) return new Response('["init",[],[{}]],');
            if (url.pathname.startsWith("/p/")) return new Response("");
            if (url.pathname === "/graphql/query") {
                const authenticated = Boolean(init.headers.cookie);
                instagramGraphQL.push(authenticated);
                if (!authenticated) return Response.json({ errors: [{ message: "Login required" }] }, { status: 401 });
                return Response.json({ data: { xdt_shortcode_media: { video_url: source + "/video.mp4" } } });
            }
        }
        if (url.hostname === "www.reddit.com") {
            redditAuthHeaders.push(init?.headers?.authorization);
            if (url.pathname === "/comments/gal123.json") {
                return Response.json([{
                    data: { children: [{ data: {
                        is_gallery: true,
                        gallery_data: { items: [{ media_id: "m1" }, { media_id: "m2" }] },
                        media_metadata: {
                            m1: { status: "valid", e: "Image", m: "image/jpeg", s: { u: source + "/image.jpg?a=1&amp;b=2" } },
                            m2: { status: "valid", e: "Image", m: "image/png", s: { u: source + "/image.jpg?c=3" } },
                        },
                    } }] },
                }]);
            }
            if (url.pathname === "/comments/xpost1.json") {
                return Response.json([{
                    data: { children: [{ data: {
                        url: "https://www.reddit.com/r/orig/comments/abc",
                        crosspost_parent_list: [{
                            post_hint: "image",
                            url: source + "/image.jpg",
                        }],
                    } }] },
                }]);
            }
        }
        if (url.hostname === "api.vimeo.com") {
            return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (url.hostname === "player.vimeo.com" && url.pathname === "/video/123456789/config") {
            return Response.json({
                video: { duration: 10, title: "Vimeo Fallback", owner: { name: "Creator" } },
                request: {
                    files: {
                        progressive: [
                            { quality: "720p", width: 1280, height: 720, url: source + "/clip.mp4" },
                            { quality: "1080p", width: 1920, height: 1080, url: source + "/video.mp4" },
                        ],
                    },
                },
            });
        }
        if (url.hostname === "www.pinterest.com" && url.pathname === "/pin/987654321/") {
            return new Response(
                '<meta content="https://i.pinimg.com/736x/ab/cd/full.jpg" name="og:image" property="og:image"/>' +
                '<img src="https://i.pinimg.com/236x/ab/cd/full.jpg">' +
                '<script>{"url":"https://i.pinimg.com/originals/ab/cd/full.jpg"}</script>'
            );
        }
        if (url.hostname === "tt.site" && url.pathname === "/short99") {
            return new Response("", {
                status: 302,
                headers: { location: "https://www.tiktok.com/@creator/video/7123456789012345678" },
            });
        }
        if (url.hostname === "www.tiktok.com" && url.pathname === "/@i/video/7123456789012345678") {
            tiktokCookies.push(String(init?.headers?.cookie || ""));
            const rehydration = {
                __DEFAULT_SCOPE__: {
                    "webapp.video-detail": {
                        itemInfo: {
                            itemStruct: {
                                author: { uniqueId: "creator" },
                                video: {
                                    playAddr: source + "/low.mp4",
                                    bitrateInfo: [
                                        { Bitrate: 500000, CodecType: "h264", PlayAddr: { UrlList: [source + "/low.mp4"] } },
                                        { Bitrate: 2500000, CodecType: "h264", PlayAddr: { UrlList: [source + "/clip.mp4"] } },
                                    ],
                                },
                            },
                        },
                    },
                },
            };
            return new Response(
                `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(rehydration)}</script>`
            );
        }
        if (url.hostname === "graphql.api.dailymotion.com") {
            if (url.pathname === "/oauth/token") {
                const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64");
                return Response.json({ access_token: `hdr.${payload}.sig` });
            }
            return Response.json({
                data: {
                    media: {
                        __typename: "Video",
                        xid: "x8silent",
                        hlsURL: source + "/dm-silent.m3u8",
                        duration: 10,
                        title: "Silent Clip",
                        channel: { displayName: "DMUser" },
                    },
                },
            });
        }
        if (url.hostname === "www.loom.com" && url.pathname.endsWith("/transcoded-url")) {
            return Response.json({ url: source + "/clip.mp4?sig=1" });
        }
        if (url.hostname === "gql.twitch.tv") {
            const parsed = JSON.parse(String(init?.body || "{}"));
            twitchGqlBodies.push(parsed);
            if (parsed?.variables?.id === "22334455") {
                return Response.json({
                    data: {
                        video: { id: "22334455", title: "Stream Highlight", lengthSeconds: 120, owner: { login: "streamer" } },
                        videoPlaybackAccessToken: { value: "tok", signature: "sig" },
                    },
                });
            }
        }
        if (url.hostname === "usher.ttvnw.net" && url.pathname === "/vod/22334455.m3u8") {
            return new Response(
                `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n${source}/audio.m3u8\n`
            );
        }
        if (url.hostname === "i.ytimg.com" && url.pathname === "/vi/dQw4w9WgXcQ/maxresdefault.jpg") {
            return new Response("fixture-image", { status: 200, headers: { "content-type": "image/jpeg" } });
        }
        if (url.hostname === "www.youtube.com" && url.pathname === "/clip/UgkxTestClip12345") {
            return new Response(
                '<html><script>{"clipConfig":{"startTimeMs":"500","endTimeMs":"1500"},"currentVideoEndpoint":{"watchEndpoint":{"videoId":"dQw4w9WgXcQ"}}}</script></html>'
            );
        }
        if (url.hostname === "api-http2.tumblr.com") return Response.json({
            response: { timeline: { elements: [{
                content: [{ type: "image", media: [{ url: source + "/image.jpg", width: 900 }] }],
                trail: [{ content: [{ type: "video", provider: "tumblr", media: { url: source + "/video.mp4" } }] }],
            }] } },
        });
        if (url.hostname === "web.facebook.com") return new Response(
            '{"__isNode":"Photo","id":"1234567890","image":{"uri":"' + source + '/image.jpg"}}',
        );
        if (url.hostname === "soundcloud.com") return new Response(
            '<script>window.__sc_version="1234567890"</script>{"hydratable":"apiClient","data":{"id":"fake-client"}}',
        );
        if (url.hostname === "api-v2.soundcloud.com") {
            if (url.pathname === "/resolve") return Response.json({
                id: 123, duration: 2000, title: "Sound fixture", user: { username: "Fixture" },
                media: { transcodings: [
                    { preset: "aac_160k", format: { protocol: "hls" }, url: "https://api-v2.soundcloud.com/high" },
                    { preset: "aac_96k", format: { protocol: "hls" }, url: "https://api-v2.soundcloud.com/low" },
                ] },
            });
            chooseSoundcloud = url.pathname;
            return Response.json({ url: source.replace("127.0.0.1", "localhost") + "/audio.m3u8" });
        }
        assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "unexpected live network request");
        return nativeFetch(input, init);
    };

    Innertube.create = async () => ({ session: { context: { client: {} } } });
    Innertube.prototype.getBasicInfo = async (id, { client }) => {
        assert.equal(client, "IOS");
        const webmSize = readFileSync(join(aac, "audio.webm")).length;
        const mp4Size = readFileSync(join(aac, "clip.mp4")).length;
        return {
            basic_info: {
                id,
                title: "Test caption",
                author: "Test author",
                duration: 3,
                thumbnail: [{ url: source + "/image.jpg" }],
            },
            playability_status: { status: "OK" },
            captions: { caption_tracks: [{ base_url: source + "/caption.vtt", language_code: "en" }] },
            streaming_data: {
                adaptive_formats: [
                    {
                        itag: 251,
                        bitrate: 160000,
                        content_length: webmSize,
                        mime_type: 'audio/webm; codecs="opus"',
                        has_audio: true,
                        has_video: false,
                        url: source + "/audio.webm",
                    },
                    {
                        itag: 140,
                        bitrate: 128000,
                        content_length: mp4Size,
                        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
                        has_audio: true,
                        has_video: false,
                        url: source + "/clip.mp4",
                    },
                    {
                        itag: 137,
                        bitrate: 2000000,
                        content_length: mp4Size,
                        mime_type: 'video/mp4; codecs="avc1.640028"',
                        has_audio: false,
                        has_video: true,
                        width: 1920,
                        height: 1080,
                        url: source + "/clip.mp4",
                    },
                ],
            },
        };
    };

    process.env.RATELIMIT_MAX = "200";
    ({ env } = await import("./src/config.js"));
    ({ createStream, createInternalStream } = await import("./src/stream/manage.js"));
    ({ probeInternalTunnel } = await import("./src/stream/internal.js"));
    const { runAPI } = await import("./src/core/api.js");
    await runAPI(express, express(), process.cwd());
    for (let i = 0; i < 30 && +env.tunnelPort === 9900; i++) await sleep(25);
    assert.notEqual(+env.tunnelPort, 9900);
});

test("a malformed tunnel link is rejected without crashing the server", async () => {
    for (const key of ["id", "exp", "sig", "sec", "iv"]) {
        const res = await get(`${api}/tunnel?${key}[toString]=x`);
        assert.equal(res.status, 400, key);
    }
});

test("HLS rewrite serves a fresh playlist; a failed size probe is optional", async () => {
    const tunnel = createInternalStream(source + "/wrong-type.m3u8", { service: "bsky" });
    const res = await get(tunnel, { redirect: "manual" });
    assert.equal(res.status, 200, JSON.stringify({ tunnel, response: res.url, headers: [...res.headers] }));
    const body = await res.text();
    assert.match(res.headers.get("content-type"), /^application\/vnd\.apple\.mpegurl/, body.slice(0, 300));
    assert.equal(res.headers.get("content-range"), null);
    assert.notEqual(res.headers.get("etag"), '"old-etag"');
    assert.match(body, /127\.0\.0\.1:\d+\/itunnel\?id=/);
    assert.equal(await probeInternalTunnel({ service: "bsky", url: source + "/probe-rejected.m3u8", isHLS: true }), -1);
});

test("chunked media streams all bytes and rejects empty media", async () => {
    const url = createInternalStream(source + "/video.mp4", { service: "youtube" });
    const res = await get(url);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), media);
    assert.equal((await get(createInternalStream(source + "/empty", { service: "vk" }))).status, 500);
    assert.equal((await get(createInternalStream(source + "/rejected-range", { service: "youtube" }))).status, 500);
});

test("FFmpeg empty output is a 500 without a download attachment", async () => {
    const url = createStream({
        url: source + "/empty", service: "youtube", type: "audio",
        filename: "empty.m4a", audioFormat: "m4a", audioCopy: true,
    });
    const res = await get(url);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("content-disposition"), null);
    await res.text();
});

test("proxy downloads omit attachments on failure and preserve byte ranges", async () => {
    const tunnel = path => createStream({
        url: source + path, service: "threads", type: "proxy", filename: "sample.mp4",
    });
    for (const [path, status] of [["/403", 403], ["/empty", 502]]) {
        const res = await get(tunnel(path));
        assert.equal(res.status, status);
        assert.equal(res.headers.get("content-disposition"), null);
        assert.match(await res.text(), /did not return a downloadable file/);
    }
    const res = await get(tunnel("/video.mp4"), { headers: { Range: "bytes=0-3" } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 0-3/${media.length}`);
    assert.match(res.headers.get("content-disposition"), /^attachment;/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), media.subarray(0, 4));
});

test("Tumblr carousel items honor alwaysProxy and download as attachments", async () => {
    const link = "https://example.tumblr.com/post/1234567890";
    const proxied = await submit(link, { alwaysProxy: true });
    assert.equal(proxied.body.status, "picker", JSON.stringify(proxied.body));
    assert.deepEqual(proxied.body.picker.map(item => item.type), ["photo", "video"]);
    for (const [item, extension] of proxied.body.picker.map((item, i) => [item, ["jpg", "mp4"][i]])) {
        assert.equal(new URL(item.url).pathname, "/tunnel");
        assert.match((await get(item.url, { method: "HEAD" })).headers.get("content-disposition"), new RegExp('^attachment; .*\\.' + extension));
    }
    assert.equal(await (await get(proxied.body.picker[0].url)).text(), "fixture-image");
    const direct = await submit(link, { alwaysProxy: false });
    assert.equal(direct.body.picker[0].url, source + "/image.jpg");
});

test("Facebook photo permalink returns a downloadable image", async () => {
    const { body } = await submit("https://www.facebook.com/photo.php?fbid=1234567890&story_fbid=999", {});
    assert.equal(body.status, "tunnel", JSON.stringify(body));
    assert.equal(body.filename, "facebook_1234567890.jpg");
    assert.equal(await (await get(body.url)).text(), "fixture-image");
});

test("Instagram retries GraphQL with its configured session when the anonymous reply has no media", async () => {
    const { loadFromFile } = await import("./src/processing/cookie/manager.js");
    const cookieFile = join(aac, "instagram-fixture.json");
    writeFileSync(cookieFile, JSON.stringify({ instagram: ["sessionid=fixture"] }));
    await loadFromFile(cookieFile);

    const { status, body } = await submit("https://www.instagram.com/reel/Fallback123/", { alwaysProxy: true });
    assert.deepEqual(instagramGraphQL, [false, true]);
    assert.equal(status, 200);
    assert.equal(body.status, "tunnel");
    assert.match(body.filename, /\.mp4$/);
    const res = await get(body.url, { headers: { Range: "bytes=0-3" } });
    assert.equal(res.status, 206);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), media.subarray(0, 4));
});

test("SoundCloud prefers the highest AAC bitrate and saves decodable M4A or MP3", async () => {
    for (const [audioFormat, extension] of [["best", ".m4a"], ["mp3", ".mp3"]]) {
        const { body } = await submit("https://soundcloud.com/fixture/test", { downloadMode: "audio", audioFormat });
        assert.equal(body.status, "tunnel", JSON.stringify(body));
        assert.equal(chooseSoundcloud, "/high");
        assert.ok(body.filename.endsWith(extension));
        const res = await get(body.url);
        assert.equal(res.status, 200);
        const bytes = Buffer.from(await res.arrayBuffer());
        const decoded = spawnSync(ffmpeg, ["-v", "error", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: bytes });
        assert.equal(decoded.status, 0, decoded.stderr?.toString());
        assert.ok(decoded.stdout.length >= 150000);
    }
});

test("YouTube caption requests download only TXT or SRT and report missing languages", async () => {
    const link = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    for (const captionFormat of ["txt", "srt"]) {
        const { body } = await submit(link, { downloadMode: "captions", captionFormat });
        assert.equal(body.status, "tunnel", JSON.stringify(body));
        assert.match(body.filename, new RegExp('\\.' + captionFormat + '$'));
        const res = await get(body.url);
        assert.equal(res.status, 200);
        assert.match(res.headers.get("content-disposition"), /^attachment;/);
        assert.match(res.headers.get("content-type"), captionFormat === "txt"
            ? /^text\/plain/ : /^application\/x-subrip/);
        const text = captionFormat === "txt"
            ? "A fixture & a check\n"
            : "1\n00:00:00,000 --> 00:00:02,000\nA fixture & a check\n";
        assert.equal(await res.text(), text);

        const navigation = await request(body.url, {
            headers: { "Sec-Fetch-Mode": "navigate" },
            signal: AbortSignal.timeout(15000),
        });
        assert.equal(navigation.statusCode, 200);
        assert.match(navigation.headers["content-type"], /^application\/octet-stream/);
        assert.match(navigation.headers.vary, /sec-fetch-mode/i);
        assert.equal(await navigation.body.text(), text);
    }
    const missing = await submit(link, { downloadMode: "captions", captionLanguage: "bg" });
    assert.equal(missing.body.error.code, "error.api.captions.language_unavailable");
    const unsupported = await submit("https://example.tumblr.com/post/1234567890", { downloadMode: "captions" });
    assert.equal(unsupported.body.error.code, "error.api.service.captions_not_supported");
});

test("Reddit omits undefined auth header and supports galleries and crosspost images", async () => {
    redditAuthHeaders.length = 0;
    const gal = await submit("https://www.reddit.com/r/pics/comments/gal123/gallery/", { alwaysProxy: false });
    assert.equal(gal.status, 200, JSON.stringify(gal.body));
    assert.equal(gal.body.status, "picker");
    assert.equal(gal.body.picker.length, 2);
    assert.equal(gal.body.picker[0].url, source + "/image.jpg?a=1&b=2");
    assert.ok(redditAuthHeaders.every(h => h === undefined), "must not send Authorization: undefined");

    const xpost = await submit("https://www.reddit.com/r/test/comments/xpost1/cross/", {});
    assert.equal(xpost.status, 200, JSON.stringify(xpost.body));
    assert.equal(xpost.body.status, "tunnel");
    assert.match(xpost.body.filename, /\.jpg$/);
});

test("Instagram supports business story HTML fallback, max-res photos, and highlights", async () => {
    const story = await submit("https://www.instagram.com/stories/bizacct/555666/", { alwaysProxy: false });
    assert.equal(story.status, 200, JSON.stringify(story.body));
    assert.equal(story.body.status, "tunnel");
    assert.equal(await (await get(story.body.url)).text(), "fixture-image");

    const hl = await submit("https://www.instagram.com/stories/highlights/179000111/", { alwaysProxy: false });
    assert.equal(hl.status, 200, JSON.stringify(hl.body));
    assert.equal(hl.body.status, "picker");
    assert.deepEqual(hl.body.picker.map(i => i.type), ["photo", "video"]);
    assert.equal(hl.body.picker[0].url, source + "/image.jpg");
});

test("Vimeo falls back to player config when OAuth fails", async () => {
    const { status, body } = await submit("https://vimeo.com/123456789", { videoQuality: "720", alwaysProxy: false });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.status, "redirect");
    assert.equal(body.url, source + "/clip.mp4");
});

test("Pinterest selects /originals/ image over lower-resolution thumbnails", async () => {
    const { default: pinterest } = await import("./src/processing/services/pinterest.js");
    const direct = await pinterest({ id: "987654321" });
    assert.equal(direct.urls, "https://i.pinimg.com/originals/ab/cd/full.jpg");
    assert.equal(direct.filename, "pinterest_987654321.jpg");

    const { status, body } = await submit("https://www.pinterest.com/pin/987654321/", { alwaysProxy: false });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.status, "tunnel");
    assert.equal(body.filename, "pinterest_987654321.jpg");
});

test("TikTok resolves tt.site short links, sends configured cookies, and picks highest bitrate", async () => {
    const { loadFromFile } = await import("./src/processing/cookie/manager.js");
    const cookieFile = join(aac, "tiktok-fixture.json");
    writeFileSync(cookieFile, JSON.stringify({
        instagram: ["sessionid=fixture"],
        tiktok: ["sessionid=tt-fixture"],
    }));
    await loadFromFile(cookieFile);

    const { status, body } = await submit("https://tt.site/short99", { alwaysProxy: false });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.status, "tunnel");
    assert.ok(tiktokCookies.some(c => c.includes("sessionid=tt-fixture")));
    const bytes = Buffer.from(await (await get(body.url)).arrayBuffer());
    assert.ok(bytes.length > 0);
});

test("Dailymotion rejects audio-only downloads for video-only silent HLS streams", async () => {
    const { status, body } = await submit("https://www.dailymotion.com/video/x8silent", { downloadMode: "audio" });
    assert.equal(status, 400);
    assert.equal(body.error.code, "error.api.fetch.empty");
});

test("Loom supports audio extraction and FLAC lossless audio format", async () => {
    const { status, body } = await submit("https://www.loom.com/share/0123456789abcdef0123456789abcdef", {
        downloadMode: "audio",
        audioFormat: "flac",
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.status, "tunnel");
    assert.ok(body.filename.endsWith(".flac"));
    const bytes = Buffer.from(await (await get(body.url)).arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString("ascii"), "fLaC");
    const decoded = spawnSync(ffmpeg, ["-v", "error", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: bytes });
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    assert.ok(decoded.stdout.length > 10000);
});

test("YouTube remuxes Opus into real Ogg Opus, supports M4A and thumbnails", async () => {
    const link = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    const opusRes = await submit(link, { downloadMode: "audio", audioFormat: "best" });
    assert.equal(opusRes.status, 200, JSON.stringify(opusRes.body));
    assert.ok(opusRes.body.filename.endsWith(".opus"));
    const opusBytes = Buffer.from(await (await get(opusRes.body.url)).arrayBuffer());
    assert.equal(opusBytes.subarray(0, 4).toString("ascii"), "OggS", "Opus output must be OggS, not raw WebM");

    const m4aRes = await submit(link, { downloadMode: "audio", audioFormat: "m4a" });
    assert.equal(m4aRes.status, 200, JSON.stringify(m4aRes.body));
    assert.ok(m4aRes.body.filename.endsWith(".m4a"));

    const thumbRes = await submit(link, { downloadMode: "thumbnail" });
    assert.equal(thumbRes.status, 200, JSON.stringify(thumbRes.body));
    assert.equal(thumbRes.body.filename, "youtube_dQw4w9WgXcQ_thumbnail.jpg");
});

test("Twitch supports VODs/highlights via HLS using parameterized GraphQL variables", async () => {
    twitchGqlBodies.length = 0;
    const { status, body } = await submit("https://www.twitch.tv/videos/22334455", { videoQuality: "1080" });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.status, "tunnel");
    assert.ok(body.filename.endsWith(".mp4"));
    assert.equal(twitchGqlBodies[0]?.variables?.id, "22334455");
});

test("YouTube Clips and universal clipStart/clipEnd trim output via FFmpeg", async () => {
    const fullRes = await submit("https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
        downloadMode: "audio",
        audioFormat: "wav",
    });
    assert.equal(fullRes.status, 200, JSON.stringify(fullRes.body));
    const fullBytes = Buffer.from(await (await get(fullRes.body.url)).arrayBuffer());

    const clipRes = await submit("https://www.youtube.com/clip/UgkxTestClip12345", {
        downloadMode: "audio",
        audioFormat: "wav",
    });
    assert.equal(clipRes.status, 200, JSON.stringify(clipRes.body));
    const clipBytes = Buffer.from(await (await get(clipRes.body.url)).arrayBuffer());
    assert.ok(clipBytes.length > 1000 && clipBytes.length < fullBytes.length * 0.65,
        `expected 1s clip (${clipBytes.length}B) to be much shorter than 3s full (${fullBytes.length}B)`);

    const badClip = await submit("https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
        clipStart: 10,
        clipEnd: 5,
    });
    assert.equal(badClip.status, 400);
    assert.equal(badClip.body.error.code, "error.api.invalid_body");
});

test("Instagram supports profile picture downloads with HD upgrade, HTML fallback, and reserved path rejection", async () => {
    const hd = await submit("https://www.instagram.com/hd.user/?igsh=fixture", { alwaysProxy: false });
    assert.equal(hd.status, 200, JSON.stringify(hd.body));
    assert.equal(hd.body.status, "tunnel");
    assert.equal(hd.body.filename, "instagram_hd.user_profile.jpg");
    assert.equal(await (await get(hd.body.url)).text(), "fixture-image");

    const htmlFallback = await submit("https://www.instagram.com/_u/htmlonly/", { alwaysProxy: false });
    assert.equal(htmlFallback.status, 200, JSON.stringify(htmlFallback.body));
    assert.equal(htmlFallback.body.status, "tunnel");
    assert.equal(htmlFallback.body.filename, "instagram_htmlonly_profile.jpg");
    assert.equal(await (await get(htmlFallback.body.url)).text(), "fixture-image");

    for (const reserved of ["https://www.instagram.com/explore/", "https://www.instagram.com/accounts/"]) {
        const res = await submit(reserved, {});
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.error.code, "error.api.link.unsupported");
    }
});
