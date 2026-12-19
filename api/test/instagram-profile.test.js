import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import instagram from "../src/processing/services/instagram.js";
import { loadFromFile } from "../src/processing/cookie/manager.js";

async function setCookies(t, map) {
    const dir = await mkdtemp(join(tmpdir(), "cobalt-ig-profile-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "cookies.json");
    await writeFile(file, JSON.stringify(map));
    t.mock.method(globalThis, "setInterval", () => 1);
    await loadFromFile(file);
}

test("instagram profile picture upgrades web_profile_info to HD user info and picks largest candidate", async t => {
    await setCookies(t, { instagram: ["sessionid=fixture; csrftoken=csrf123"] });

    let userInfoResponse;
    t.mock.method(globalThis, "fetch", input => {
        const url = new URL(input);
        if (url.pathname === "/api/v1/users/web_profile_info/") {
            return Promise.resolve(Response.json({
                data: {
                    user: {
                        id: "424242",
                        username: "alice.dev",
                        profile_pic_url: "https://cdn.example/150.jpg",
                        profile_pic_url_hd: "https://cdn.example/320.jpg",
                    },
                },
            }));
        }
        if (url.hostname === "www.instagram.com" && url.pathname === "/api/v1/users/424242/info/") {
            return Promise.resolve(Response.json(userInfoResponse));
        }
        if (url.hostname === "i.instagram.com" && url.pathname === "/api/v1/users/424242/info/") {
            return Promise.resolve(Response.json({ status: "fail" }));
        }
        throw new Error(`unexpected request: ${url}`);
    });

    // hd_profile_pic_url_info (1080x1080) beats hd_profile_pic_versions (320x320) and profile_pic_url_hd
    userInfoResponse = {
        user: {
            hd_profile_pic_url_info: { url: "https://cdn.example/1080.jpg", width: 1080, height: 1080 },
            hd_profile_pic_versions: [{ url: "https://cdn.example/640.jpg", width: 640, height: 640 }],
        },
    };
    const hd = await instagram({ profileUsername: "alice.dev" });
    assert.deepEqual(hd, {
        urls: "https://cdn.example/1080.jpg",
        isPhoto: true,
        filename: "instagram_alice.dev_profile.jpg",
    });

    // Larger hd_profile_pic_versions entry beats smaller hd_profile_pic_url_info
    userInfoResponse = {
        user: {
            hd_profile_pic_url_info: { url: "https://cdn.example/320.jpg", width: 320, height: 320 },
            hd_profile_pic_versions: [
                { url: "https://cdn.example/640.jpg", width: 640, height: 640 },
                { url: "https://cdn.example/1440.jpg", width: 1440, height: 1440 },
            ],
        },
    };
    assert.equal((await instagram({ profileUsername: "alice.dev" })).urls, "https://cdn.example/1440.jpg");

    // Does not downgrade from profile_pic_url_hd (320) to plain profile_pic_url (150)
    userInfoResponse = {
        user: {
            profile_pic_url: "https://cdn.example/150.jpg",
        },
    };
    assert.equal((await instagram({ profileUsername: "alice.dev" })).urls, "https://cdn.example/320.jpg");
});

test("instagram profile picture falls back to xig_user_by_username JSON and og:image without cookies", async t => {
    await setCookies(t, {});

    let htmlBody = "";
    t.mock.method(globalThis, "fetch", input => {
        const url = new URL(input);
        if (url.pathname === "/api/v1/users/web_profile_info/") {
            return Promise.resolve(Response.json({ require_login: true }, { status: 401 }));
        }
        if (url.hostname === "i.instagram.com" && url.pathname.endsWith("/info/")) {
            return Promise.resolve(Response.json({ status: "fail" }));
        }
        if (url.hostname === "www.instagram.com" && url.pathname === "/pubuser/") {
            return Promise.resolve(new Response(htmlBody));
        }
        throw new Error(`unexpected request: ${url}`);
    });

    // Skips earlier null xig_user_by_username and parses real embedded object
    htmlBody =
        '{"xig_user_by_username":null}' +
        '{"xig_user_by_username":{"pk":"777","username":"pubuser","profile_pic_url":"https:\\/\\/cdn.example\\/ssr.jpg?a=1&b=2"}}';
    const fromSsr = await instagram({ profileUsername: "pubuser" });
    assert.deepEqual(fromSsr, {
        urls: "https://cdn.example/ssr.jpg?a=1&b=2",
        isPhoto: true,
        filename: "instagram_pubuser_profile.jpg",
    });

    // Falls back to og:image with HTML entity unescaping
    htmlBody =
        '<meta property="og:image" content="https://scontent.cdninstagram.com/v/t51/avatar.jpg?a=1&amp;b=2">';
    const fromOg = await instagram({ profileUsername: "pubuser" });
    assert.equal(fromOg.urls, "https://scontent.cdninstagram.com/v/t51/avatar.jpg?a=1&b=2");

    // Ignores generic static Instagram site logo in og:image for missing accounts
    htmlBody =
        '<meta property="og:image" content="https://static.cdninstagram.com/rsrc.php/v3/yI/r/logo.png">';
    assert.deepEqual(await instagram({ profileUsername: "pubuser" }), { error: "fetch.empty" });
});

test("instagram profile picture retries anonymous HTML if cookie HTML fails and rejects reserved names", async t => {
    await setCookies(t, { instagram: ["sessionid=expired"] });

    const htmlCookieFlags = [];
    t.mock.method(globalThis, "fetch", (input, init) => {
        const url = new URL(input);
        if (url.pathname === "/api/v1/users/web_profile_info/") {
            return Promise.resolve(Response.json({ status: "fail" }, { status: 401 }));
        }
        if (url.hostname === "www.instagram.com" && url.pathname === "/public_user/") {
            const hasCookie = Boolean(init?.headers?.cookie);
            htmlCookieFlags.push(hasCookie);
            if (hasCookie) return Promise.resolve(new Response("<html>login wall</html>"));
            return Promise.resolve(new Response(
                '<meta property="og:image" content="https://scontent.cdninstagram.com/v/t51/anon.jpg">'
            ));
        }
        throw new Error(`unexpected request: ${url}`);
    });

    const res = await instagram({ profileUsername: "public_user" });
    assert.deepEqual(htmlCookieFlags, [true, false]);
    assert.equal(res.urls, "https://scontent.cdninstagram.com/v/t51/anon.jpg");

    assert.deepEqual(await instagram({ profileUsername: "explore" }), { error: "link.unsupported" });
    assert.deepEqual(await instagram({ profileUsername: "accounts" }), { error: "link.unsupported" });
    assert.deepEqual(await instagram({ profileUsername: ".." }), { error: "link.unsupported" });
});
