import assert from "node:assert/strict";
import { test } from "node:test";
import { env } from "../src/config.js";
import { extract } from "../src/processing/url.js";
import loom from "../src/processing/services/loom.js";
import newgrounds from "../src/processing/services/newgrounds.js";
import ok from "../src/processing/services/ok.js";
import snapchat from "../src/processing/services/snapchat.js";
import { handleHlsPlaylist } from "../src/stream/internal-hls.js";
import { getInternalTunnelFromURL, verifyStream } from "../src/stream/manage.js";
import { setTunnelPort } from "../src/config.js";

env.apiURL = 'http://127.0.0.1:9900/';

const respondWith = (t, body, init) => t.mock.method(globalThis, 'fetch', async () => new Response(body, init));

const readTunnel = url => {
    const { id, sig, exp, sec, iv } = Object.fromEntries(new URL(url).searchParams);
    return verifyStream(id, sig, exp, sec, iv);
};

const okPage = metadata => `<div data-module="OKVideo" class="x" data-options="${
    JSON.stringify({ flashvars: { metadata } }).replaceAll('"', '&quot;')
}" data-l="x">`;

const okVideo = movie => ({
    provider: 'UPLOADED_ODKL', author: {}, compilationTitle: 'channel',
    movie: { title: ' clip ', duration: '93', ...movie },
    videos: [
        { name: 'sd', url: 'https://example.invalid/sd', disallowed: false },
        { name: 'full', url: 'https://example.invalid/full', disallowed: false },
    ],
});

test('ok reads video metadata sent as an object or as a string', async t => {
    for (const metadata of [okVideo(), JSON.stringify(okVideo())]) {
        respondWith(t, okPage(metadata));
        const result = await ok({ id: '1', quality: '480' });
        assert.equal(result.urls, 'https://example.invalid/sd');
        assert.equal(result.filenameAttributes.author, 'channel');
    }
});

test('ok recognises live videos under both names of the flag', async t => {
    for (const flag of ['is_live', 'isLive']) {
        respondWith(t, okPage(okVideo({ [flag]: true })));
        assert.deepEqual(await ok({ id: '1', quality: 'max' }), { error: 'content.video.live' });
    }
});

test('ok tries again when it is sent to the login page', async t => {
    let requests = 0;
    const answer = (url, body) => Object.defineProperty(new Response(body), 'url', { value: url });
    const login = answer.bind(null, 'https://ok.ru/web-api/vkidAutologin?errorCode=1', '<html></html>');
    t.mock.method(globalThis, 'fetch', async () => ++requests < 3
        ? login() : answer('https://ok.ru/video/1', okPage(okVideo())));
    assert.equal((await ok({ id: '1', quality: 'max' })).urls, 'https://example.invalid/full');
    assert.equal(requests, 3);

    // a page without a video is not worth another request
    requests = 0;
    t.mock.method(globalThis, 'fetch', async () => (requests++, answer('https://ok.ru/video/1', 'gone')));
    assert.deepEqual(await ok({ id: '1', quality: 'max' }), { error: 'fetch.empty' });
    assert.equal(requests, 1);
});

const signature = '?Policy=p_&Signature=s~&Key-Pair-Id=k';
const hls = `https://luna.loom.com/id/1/rev/2/resource/hls/`;
const master = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="audio",DEFAULT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="audio",CLOSED-CAPTIONS=NONE
video-2000.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="audio",CLOSED-CAPTIONS=NONE
video-4000.m3u8
`;

test('loom uses the signed playlist when a video has no mp4', async t => {
    t.mock.method(globalThis, 'fetch', async input => {
        const url = new URL(input);
        if (url.pathname.startsWith('/api/')) return new Response(null, { status: 204 });
        if (url.pathname.startsWith('/share/')) {
            return new Response(`"x":{"__typename":"CloudfrontSignedUrlPayload","url":"${
                (hls + 'playlist-split.m3u8' + signature).replaceAll('&', '\\u0026')
            }"}`);
        }
        assert.equal(url.href, hls + 'playlist-split.m3u8' + signature);
        return new Response(master);
    });

    const get = quality => loom({ id: 'a', quality });
    const best = await get('max');
    assert.equal(best.isHLS, true);
    assert.deepEqual(best.urls, [`${hls}video-4000.m3u8${signature}`, `${hls}audio.m3u8${signature}`]);
    assert.equal((await get('720')).urls[0], `${hls}video-2000.m3u8${signature}`);
    // nothing that small exists, so take the smallest
    assert.equal((await get('144')).urls[0], `${hls}video-2000.m3u8${signature}`);
});

test('loom segments keep the signature of their playlist, other services are left alone', async () => {
    setTunnelPort(9901);
    const segmentURL = async service => {
        let sent;
        const res = { status() {}, setHeader() {}, removeHeader() {}, send(body) { sent = body } };
        const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:5,\nvideo-0.ts\n#EXT-X-ENDLIST\n';
        await handleHlsPlaylist(
            { service, url: hls + 'video.m3u8' + signature, headers: new Map(), controller: new AbortController() },
            { body: { text: async () => playlist } }, res
        );
        return getInternalTunnelFromURL(sent.split('\n').find(line => line.startsWith('http'))).url;
    };
    assert.equal(await segmentURL('loom'), `${hls}video-0.ts${signature}`);
    assert.equal(await segmentURL('vimeo'), `${hls}video-0.ts`);
});

const cdn = name => `https://cf-st.sc-cdn.net/d/${name}?mo=1&uc=46`;
const story = (...items) => ({ kind: 'story', sequence: { items }, title: 'story' });
const snapchatPage = (...entries) => {
    const payload = `5:${JSON.stringify({ items: entries })}\n`;
    // next.js splits the data at arbitrary places
    return [payload.slice(0, 70), payload.slice(70)]
        .map(part => `<script>self.__next_f.push([1,${JSON.stringify(part)}])</script>`).join('');
};
const profile = snapchatPage(
    { playback: story(
        { kind: 'video', id: 'live-1', src: cdn('a'), posterSrc: cdn('a-poster') },
        { kind: 'video', id: 'live-2', src: cdn('b') },
        { kind: 'image', id: 'live-3', src: cdn('c') },
    ), tile: { id: 'live-3', contentType: 'live_story' } },
    { tile: { id: 'spot', contentType: 'spotlight' }, playback: { kind: 'spotlight', video: { id: 'spot' } } },
    { playback: { ...story({ kind: 'image', id: 'old-1', src: cdn('d') }), title: 'a "quoted" } title' },
      tile: { id: 'highlight-1', contentType: 'story' } },
);

test('snapchat spotlight reads the video of the requested page', async t => {
    respondWith(t, `<meta property="og:video:type" content="video/mp4"/><meta property="og:video" content="${
        cdn('spot').replaceAll('&', '&amp;')
    }"/>`);
    assert.equal((await snapchat({ spotlightId: 'x' })).urls, cdn('spot'));

    respondWith(t, '<meta property="og:video" content="https://example.invalid/x"/>');
    assert.deepEqual(await snapchat({ spotlightId: 'x' }), { error: 'fetch.fail' });
});

test('snapchat profiles offer every item of the current story', async t => {
    respondWith(t, profile);
    const { picker } = await snapchat({ username: 'fixture' });
    assert.deepEqual(picker.map(item => item.type), ['video', 'video', 'photo']);
    assert.deepEqual(picker.map(item => item.url), ['a', 'b', 'c'].map(cdn));
    assert.equal((await readTunnel(picker[0].thumb)).urls.length > 0, true);
    assert.equal(picker[1].thumb, undefined);
    assert.ok(picker[2].thumb);

    const proxied = await snapchat({ username: 'fixture', alwaysProxy: true });
    assert.equal((await readTunnel(proxied.picker[2].url)).filename, 'snapchat_fixture_3.jpg');
});

test('snapchat returns the requested snap or highlight and never another one', async t => {
    respondWith(t, profile);
    const get = storyId => snapchat({ username: 'fixture', storyId });
    assert.equal((await get('live-2')).urls, cdn('b'));
    const photo = await get('live-3');
    assert.equal(photo.urls, cdn('c'));
    assert.equal(photo.isPhoto, true);
    assert.deepEqual((await get('highlight-1')).picker.map(item => item.url), [cdn('d')]);
    assert.deepEqual(await get('gone'), { error: 'fetch.fail' });
});

test('snapchat reads the page of a single highlight', async t => {
    const id = '029f2cc3-c0df-46c2-b610-485c137f9a0a';
    const { sequence } = story({ kind: 'image', id: 'old-1', src: cdn('d') });
    const mock = respondWith(t, snapchatPage({ sequence, label: 'Highlight', storyId: id }));
    const { picker } = await snapchat({ username: 'fixture', storyId: id });
    assert.deepEqual(picker.map(item => item.url), [cdn('d')]);
    assert.equal(mock.mock.calls[0].arguments[0], `https://www.snapchat.com/@fixture/highlight/${id}`);
});

test('snapchat links with the new @name form are recognised', () => {
    const pattern = path => ({ ...extract(new URL(`https://www.snapchat.com/${path}`)).patternMatch });
    assert.deepEqual(pattern('@some.name-1'), { username: 'some.name-1' });
    assert.deepEqual(pattern('@name/abc_D-1'), { username: 'name', storyId: 'abc_D-1' });
    assert.deepEqual(pattern('@name/highlight/abc-1'), { username: 'name', storyId: 'abc-1' });
    assert.deepEqual(pattern('@name/spotlight/W7_a-1'), { username: 'name', spotlightId: 'W7_a-1' });
});

test('newgrounds audio reports a blocked page instead of crashing', async t => {
    respondWith(t, '<title>NG Guard</title>', { status: 403 });
    assert.deepEqual(await newgrounds({ audioId: '1' }), { error: 'fetch.fail' });
});
