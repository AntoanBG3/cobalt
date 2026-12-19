import assert from "node:assert/strict";
import { test } from "node:test";
import { env } from "../src/config.js";
import match from "../src/processing/match.js";
import instagram from "../src/processing/services/instagram.js";
import pinterest from "../src/processing/services/pinterest.js";
import reddit from "../src/processing/services/reddit.js";
import tiktok from "../src/processing/services/tiktok.js";
import { verifyStream } from "../src/stream/manage.js";

env.apiURL = 'http://127.0.0.1:9900/';

const respondWith = (t, body) => t.mock.method(globalThis, 'fetch', async () => new Response(
    typeof body === 'string' ? body : JSON.stringify(body)
));

const readTunnel = url => {
    const { id, sig, exp, sec, iv } = Object.fromEntries(new URL(url).searchParams);
    return verifyStream(id, sig, exp, sec, iv);
};

const tiktokPage = video => `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${
    JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: {
        author: { uniqueId: 'fixture' }, video,
    } } } } })
}</script>`;

const bitrate = (CodecType, Bitrate) => ({
    CodecType, Bitrate, PlayAddr: { UrlList: [`https://example.invalid/${CodecType}-${Bitrate}`] },
});

test('tiktok only returns h265 when it is allowed or nothing else exists', async t => {
    const playAddr = 'https://example.invalid/default';
    const onlyH265 = [bitrate('h265_hvc1', 1), bitrate('h265_hvc1', 2)];

    respondWith(t, tiktokPage({ playAddr, bitrateInfo: onlyH265 }));
    assert.equal((await tiktok({ postId: '1', h265: false })).urls, playAddr);
    assert.equal((await tiktok({ postId: '1', h265: true })).urls, 'https://example.invalid/h265_hvc1-2');

    respondWith(t, tiktokPage({ playAddr, bitrateInfo: [...onlyH265, bitrate('h264', 1)] }));
    assert.equal((await tiktok({ postId: '1', h265: false })).urls, 'https://example.invalid/h264-1');

    respondWith(t, tiktokPage({ bitrateInfo: onlyH265 }));
    assert.equal((await tiktok({ postId: '1', h265: false })).urls, 'https://example.invalid/h265_hvc1-2');
});

const pin = path => `https://i.pinimg.com/${path}`;

test('pinterest returns the largest version of the requested pin only', async t => {
    const own = '3f/1b/ba/3f1bbacb688be6f52b2c1ffcd8a14c28';
    const other = `"${pin('originals/d5/3b/01/d53b014d86a6b6761bf649a0ed813c2b.png')}"`;
    const meta = `<meta content="${pin(`736x/${own}.jpg`)}" data-app="true" name="og:image" property="og:image"/>`;

    respondWith(t, `${other}${meta}"${pin(`564x/${own}.jpg`)}"`);
    assert.equal((await pinterest({ id: '1' })).urls, pin(`736x/${own}.jpg`));

    // animated pins have a jpg preview, but the original is a gif
    respondWith(t, `${other}${meta}"${pin(`originals/${own}.gif`)}"`);
    const gif = await pinterest({ id: '1' });
    assert.equal(gif.urls, pin(`originals/${own}.gif`));
    assert.equal(gif.filename, 'pinterest_1.gif');
});

test('pinterest never returns media of other pins when the pin does not exist', async t => {
    const image = `"${pin('originals/bb/bb/bb/other.jpg')}"`;
    const video = '"url":"https://v1.pinimg.com/videos/other.mp4"';
    for (const page of [image, video, image + video]) {
        respondWith(t, page);
        assert.deepEqual(await pinterest({ id: 'eeeeeee' }), { error: 'fetch.empty' });
    }
});

test('pinterest finds the mp4 of a video when the page only has its playlist', async t => {
    const page = `<meta content="${pin('736x/aa/aa/aa/own.jpg')}" name="og:image" property="og:image"/>`
        + '"url":"https://v1.pinimg.com/videos/mc/hls/c8/67/44/c867.m3u8"';
    const mp4 = 'https://v1.pinimg.com/videos/mc/720p/c8/67/44/c867.mp4';
    const respond = status => t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (init?.method !== 'HEAD') return new Response(page);
        assert.equal(url, mp4);
        return new Response(null, { status });
    });

    respond(200);
    const video = await pinterest({ id: '1' });
    assert.equal(video.urls, mp4);
    assert.equal(video.filename, 'pinterest_1.mp4');

    respond(403);
    assert.equal((await pinterest({ id: '1' })).urls, pin('736x/aa/aa/aa/own.jpg'));
});

test('reddit gallery animations served as mp4 are named mp4', async t => {
    const media = s => ({ status: 'valid', e: 'AnimatedImage', m: 'image/gif', s });
    respondWith(t, [{ data: { children: [{ data: {
        is_gallery: true,
        gallery_data: { items: [{ media_id: 'a' }, { media_id: 'b' }] },
        media_metadata: {
            a: media({ mp4: 'https://example.invalid/a.gif?format=mp4', gif: 'https://example.invalid/a.gif' }),
            b: media({ gif: 'https://example.invalid/b.gif' }),
        },
    } }] } }]);
    const { picker } = await reddit({ id: 'fixture', alwaysProxy: true });
    assert.equal((await readTunnel(picker[0].url)).filename, 'reddit_fixture_1.mp4');
    assert.equal((await readTunnel(picker[1].url)).filename, 'reddit_fixture_2.gif');
});

test('tumblr audio mode extracts audio from a post with a video and an image', async t => {
    respondWith(t, { response: { timeline: { elements: [{ trail: [], content: [
        { type: 'image', media: [{ url: 'https://example.invalid/image.jpg', width: 1 }] },
        { type: 'video', provider: 'tumblr', media: { url: 'https://example.invalid/video.mp4' } },
    ] }] } } });
    const request = downloadMode => match({
        host: 'tumblr',
        patternMatch: { id: '1', user: 'fixture' },
        params: {
            url: new URL('https://fixture.tumblr.com/post/1'), downloadMode, audioFormat: 'mp3', audioBitrate: '128',
            filenameStyle: 'basic', localProcessing: 'disabled', videoQuality: '1080',
        },
    });

    const audio = await request('audio');
    assert.equal(audio.body.status, 'tunnel');
    assert.equal((await readTunnel(audio.body.url)).type, 'audio');
    assert.equal((await request('auto')).body.status, 'picker');
});

test('instagram reaches graphql when the embed page has no post data', async t => {
    const video = 'https://example.invalid/reel.mp4';
    t.mock.method(globalThis, 'fetch', async input => {
        const { pathname } = new URL(input);
        if (pathname === '/graphql/query') {
            return Response.json({ data: { xdt_shortcode_media: { video_url: video } } });
        }
        if (pathname.includes('/oembed/')) return Response.json({});
        return new Response('<html>login</html>');
    });
    assert.equal((await instagram({ postId: 'fixture' })).urls, video);
});
