import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import express from "express";

test('a failed FFmpeg process fails its partially streamed attachment', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cobalt-render-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    process.env.FFMPEG_BIN = join(dir, 'ffmpeg');
    // Simulate a renderer that starts an attachment and then cannot finish it.
    await writeFile(process.env.FFMPEG_BIN, `#!${process.execPath}
const { writeSync } = require('node:fs');
writeSync(3, 'partial output');
setTimeout(() => { process.exitCode = 1; }, 250);
`, { mode: 0o755 });
    const { default: ffmpeg } = await import("../src/stream/ffmpeg.js");
    const app = express();
    app.get('/download', (_, res) => ffmpeg.convertAudio({
        urls: 'https://example.invalid/input.wav', filename: 'file.mp3', audioFormat: 'mp3',
    }, res));
    const server = createServer(app);
    server.listen(0, '127.0.0.1');
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/download`);
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'partial output');
    await assert.rejects(reader.read());
});
