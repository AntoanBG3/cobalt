import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import express from "express";
import ffmpeg from "ffmpeg-static";
import { Agent, setGlobalDispatcher } from "undici";
import { env, setTunnelPort } from "../src/config.js";
import matchAction from "../src/processing/match-action.js";
import { internalStream } from "../src/stream/internal.js";
import { createStream, getInternalTunnel, verifyStream } from "../src/stream/manage.js";
import stream from "../src/stream/stream.js";

const dispatcher = new Agent();
setGlobalDispatcher(dispatcher);
after(() => dispatcher.destroy());

const readTunnel = url => {
    const { id, sig, exp, sec, iv } = Object.fromEntries(new URL(url).searchParams);
    return verifyStream(id, sig, exp, sec, iv);
};

const mutedResponse = (host, r, clip) => {
    env.apiURL = 'http://127.0.0.1:9900/';
    return matchAction({
        r, host, isAudioMuted: true, isAudioOnly: false, audioFormat: 'mp3', audioBitrate: '128',
        filenameStyle: 'basic', localProcessing: 'disabled', alwaysProxy: false, ...clip,
    });
};

const youtube = {
    type: 'merge',
    urls: ['https://example.invalid/video', 'https://example.invalid/audio'],
    filenameAttributes: {
        service: 'youtube', id: 'fixture', title: 'fixture', author: 'fixture',
        resolution: '1x1', qualityLabel: '1p', extension: 'mp4', youtubeFormat: 'h264',
    },
};

test('muted downloads with separate video and audio are trimmed with ffmpeg', async () => {
    const clipped = await readTunnel(mutedResponse('youtube', youtube, { clipStart: 10, clipEnd: 20 }).body.url);
    assert.equal(clipped.type, 'mute');
    assert.equal(clipped.clipStart, 10);
    assert.equal(clipped.clipEnd, 20);

    const full = await readTunnel(mutedResponse('youtube', youtube).body.url);
    assert.equal(full.type, 'proxy');
});

test('muted reddit videos without audio are tunneled when trimmed', () => {
    const video = { typeId: 'redirect', urls: 'https://example.invalid/video.mp4', filename: 'fixture.mp4' };
    assert.equal(mutedResponse('reddit', video, { clipStart: 1, clipEnd: 2 }).body.status, 'tunnel');
    assert.equal(mutedResponse('reddit', video).body.status, 'redirect');
});

const toSeconds = time => time.split(':').reduce((total, part) => total * 60 + Number(part), 0);

for (const [name, cues, expected] of [
    [
        'drops cues that end before the clip',
        '00:01.000 --> 00:03.000\nearly\n\n00:12.000 --> 00:14.000\ninside\n',
        { inside: 2 },
    ],
    [
        'keeps a cue that is already on screen when the clip starts',
        '00:09.000 --> 00:11.500\nspanning\n\n00:12.000 --> 00:14.000\ninside\n',
        { spanning: 0, inside: 2 },
    ],
]) {
    test(`trimmed subtitles: ${name}`, { timeout: 20000 }, async t => {
        const dir = mkdtempSync(join(tmpdir(), 'cobalt-clip-'));
        const source = join(dir, 'source.mp4');
        const input = spawnSync(ffmpeg, [
            '-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=30:r=10',
            '-f', 'lavfi', '-i', 'anullsrc', '-shortest', '-c:v', 'libx264', '-g', '10', '-bf', '0',
            '-c:a', 'aac', '-movflags', 'faststart', source,
        ]);
        assert.equal(input.status, 0, input.stderr?.toString());

        const app = express();
        const server = createServer(app);
        t.after(() => {
            server.close();
            server.closeAllConnections();
            rmSync(dir, { recursive: true, force: true });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address();
        setTunnelPort(port);
        env.apiURL = `http://127.0.0.1:${port}/`;

        app.get('/source.mp4', (_, res) => res.sendFile(source));
        app.get('/subtitles.vtt', (_, res) => res.type('text/vtt').send(`WEBVTT\n\n${cues}`));
        app.get('/itunnel', (req, res) => internalStream(getInternalTunnel(req.query.id), res));
        app.get('/tunnel', async (req, res) => {
            const { id, sig, exp, sec, iv } = req.query;
            return stream(res, await verifyStream(id, sig, exp, sec, iv));
        });

        const response = await fetch(createStream({
            type: 'remux', service: 'loom', filename: 'clip.mp4', headers: {},
            url: new URL('/source.mp4', env.apiURL).href,
            subtitles: new URL('/subtitles.vtt', env.apiURL).href,
            clipStart: 10, clipEnd: 20,
        }));
        assert.equal(response.status, 200);
        const output = Buffer.from(await response.arrayBuffer());

        const read = (...args) => {
            const result = spawnSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', ...args, 'pipe:1'], { input: output });
            assert.equal(result.status, 0, result.stderr?.toString());
            return result.stdout.toString();
        };

        const found = Object.fromEntries(
            [...read('-map', '0:s:0', '-f', 'webvtt').matchAll(/^(\S+) --> \S+\n(\w+)/gm)]
                .map(([, start, text]) => [text, toSeconds(start)])
        );
        assert.deepEqual(Object.keys(found), Object.keys(expected));
        for (const [text, start] of Object.entries(expected)) {
            assert.ok(Math.abs(found[text] - start) < 0.5, `${text} starts at ${found[text]}, expected ${start}`);
        }
    });
}
