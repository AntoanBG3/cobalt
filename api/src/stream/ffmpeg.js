import ffmpeg from "ffmpeg-static";
import { spawn } from "child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { create as contentDisposition } from "content-disposition-header";

import { env } from "../config.js";
import { cleanMessage, describeError, logEvent, markFailed } from "../misc/event-log.js";
import { countFFmpegFailure } from "../misc/daily-totals.js";
import { destroyInternalStream } from "./manage.js";
import { hlsExceptions } from "../processing/service-config.js";
import { closeResponse, estimateTunnelLength, estimateAudioMultiplier } from "./shared.js";

const metadataTags = new Set([
    "album",
    "composer",
    "genre",
    "copyright",
    "title",
    "artist",
    "album_artist",
    "track",
    "date",
    "sublanguage"
]);

const convertMetadataToFFmpeg = (metadata) => {
    const args = [];

    for (const [ name, value ] of Object.entries(metadata)) {
        if (metadataTags.has(name)) {
            if (name === "sublanguage") {
                args.push('-metadata:s:s:0', `language=${value}`);
                continue;
            }
            args.push('-metadata', `${name}=${value.replace(/[\u0000-\u0009]/g, '')}`); // skipcq: JS-0004
        } else {
            throw `${name} metadata tag is not supported.`;
        }
    }

    return args;
}

const killProcess = (p) => {
    if (!p?.pid || p.exitCode !== null || p.signalCode !== null) return;
    p.kill('SIGTERM');
    const timer = setTimeout(() => p.kill('SIGKILL'), 5000).unref();
    p.once('exit', () => clearTimeout(timer));
}

const getCommand = (args) => {
    if (typeof env.processingPriority === 'number' && !isNaN(env.processingPriority)) {
        return ['nice', ['-n', env.processingPriority.toString(), ffmpeg, ...args]]
    }
    return [ffmpeg, args]
}

const MAX_STDERR = 4096;

// Keeps the end of FFmpeg's error output, and only whole lines of it: half a
// URL or title would be harder to recognise and remove.
const collectErrors = (stderr) => {
    let tail = '', cut = false;
    stderr?.setEncoding('utf8').on('error', () => {}).on('data', chunk => {
        tail += chunk;
        if (tail.length > MAX_STDERR) {
            tail = tail.slice(-MAX_STDERR);
            cut = true;
        }
    });
    return () => (cut ? tail.slice(tail.indexOf('\n') + 1 || tail.length) : tail)
        .split(/[\r\n]+/).filter(line => line.trim()).slice(-3);
}

const render = async (res, streamInfo, ffargs, estimateMultiplier) => {
    let process, readErrors;
    const startedAt = Date.now();
    const urls = Array.isArray(streamInfo.urls) ? streamInfo.urls : [streamInfo.urls];
    const probe = new AbortController();
    let stopped = false;
    const finish = (success = false) => {
        if (stopped) return;
        stopped = true;
        probe.abort();
        killProcess(process);
        urls.forEach(destroyInternalStream);

        if (res.destroyed) return;
        if (!res.headersSent) {
            res.removeHeader('Content-Disposition');
            res.removeHeader('Estimated-Content-Length');
            closeResponse(res);
        } else if (success) {
            res.end();
        } else {
            markFailed(res);
            res.destroy();
        }
    };
    if (res.destroyed) return finish();
    res.once('close', () => finish());

    // finish() stops FFmpeg when the client leaves, which is not a failure
    let reported = false;
    const reportFailure = (exit, error) => {
        if (stopped || reported) return;
        reported = true;
        countFFmpegFailure();
        const { urls, subtitles, filename, metadata } = streamInfo;
        const known = [urls, subtitles, filename, filename?.replace(/\.\w+$/, ''), metadata];
        logEvent('ffmpeg', {
            req: res.req?._logId, svc: streamInfo.service, type: streamInfo.type,
            exit, ms: Date.now() - startedAt,
            ...(error && describeError(error, known)),
            ...(readErrors && { msg: readErrors().map(line => cleanMessage(line, known)).join(' | ') }),
        });
    };

    try {
        const args = [
            '-loglevel', env.accessLog ? 'error' : '-8',
            ...ffargs,
        ];

        process = spawn(...getCommand(args), {
            windowsHide: true,
            stdio: [
                'inherit', 'inherit', env.accessLog ? 'pipe' : 'inherit',
                'pipe'
            ],
        });

        if (env.accessLog) readErrors = collectErrors(process.stderr);

        const exitCode = once(process, 'close').then(([code, signal]) => {
            if (code !== 0) reportFailure(code ?? signal);
            return code;
        }, error => {
            reportFailure('spawn', error);
            return -1;
        });
        const [,,, muxOutput] = process.stdio;

        res.setHeader('Connection', 'keep-alive');
        res.setHeader('Content-Disposition', contentDisposition(streamInfo.filename));

        // Progress estimates are optional. Start streaming if the output is
        // ready first, and cancel any outstanding size requests.
        const { signal } = probe;
        const estimatedLength = await Promise.race([
            estimateTunnelLength(streamInfo, estimateMultiplier, signal).catch(() => -1),
            once(muxOutput, 'readable', { signal }).then(() => -1),
            exitCode.then(() => -1),
        ]);
        probe.abort();

        if (stopped) return;
        res.setHeader('Estimated-Content-Length', estimatedLength);

        // Drain queued output before ending the HTTP response, but only mark
        // the download complete if the renderer exits successfully.
        const [code] = await Promise.all([exitCode, pipeline(muxOutput, res, { end: false })]);
        finish(code === 0);
    } catch (error) {
        reportFailure('pipe', error);
        finish();
    }
}

const getClipStart = (streamInfo) =>
    typeof streamInfo.clipStart === 'number' && Number.isFinite(streamInfo.clipStart) && streamInfo.clipStart > 0
        ? streamInfo.clipStart
        : undefined;

const getClipDuration = (streamInfo) => {
    if (typeof streamInfo.clipEnd !== 'number' || !Number.isFinite(streamInfo.clipEnd)) return;
    const start = getClipStart(streamInfo) || 0;
    const duration = streamInfo.clipEnd - start;
    return duration > 0 ? duration : undefined;
};

// seeking lands on the cue before the clip, and its negative timestamp would
// shift the whole file. drop cues that end before the clip starts, and cut
// the beginning of those that are already on screen at that point.
const trimSubtitles = [
    "noise=drop='lte(pts+duration,0)'",
    "setts=pts='max(PTS,0)':dts='max(DTS,0)':duration='DURATION+min(PTS,0)'",
].join(',');

const remux = async (streamInfo, res) => {
    const format = streamInfo.filename.split('.').pop();
    const urls = Array.isArray(streamInfo.urls) ? streamInfo.urls : [streamInfo.urls];
    const clipStart = getClipStart(streamInfo);
    const clipDuration = getClipDuration(streamInfo);
    const args = urls.flatMap(url => [
        ...(clipStart !== undefined ? ['-ss', String(clipStart)] : []),
        '-i', url,
    ]);

    // if the stream type is merge, we expect two URLs
    if (streamInfo.type === 'merge' && urls.length !== 2) {
        return closeResponse(res);
    }

    if (streamInfo.subtitles) {
        args.push(
            ...(clipStart !== undefined ? ['-ss', String(clipStart)] : []),
            '-i', streamInfo.subtitles,
            '-map', `${urls.length}:s`,
            '-c:s', format === 'mp4' ? 'mov_text' : 'webvtt',
            ...(clipStart !== undefined ? ['-bsf:s', trimSubtitles] : []),
        );
    }

    if (urls.length === 2) {
        args.push(
            '-map', '0:v',
            '-map', '1:a',
        );
    } else {
        args.push(
            '-map', '0:v:0',
            '-map', '0:a:0?'
        );
    }

    args.push(
        '-c:v', 'copy',
        ...(streamInfo.type === 'mute' ? ['-an'] : ['-c:a', 'copy'])
    );

    if (format === 'mp4') {
        args.push('-movflags', 'faststart+frag_keyframe+empty_moov');
    }

    if (streamInfo.type !== 'mute' && streamInfo.isHLS && hlsExceptions.has(streamInfo.service)) {
        if (streamInfo.service === 'youtube' && format === 'webm') {
            args.push('-c:a', 'libopus');
        } else {
            args.push('-c:a', 'aac', '-bsf:a', 'aac_adtstoasc');
        }
    }

    if (streamInfo.metadata) {
        args.push(...convertMetadataToFFmpeg(streamInfo.metadata));
    }

    if (clipDuration !== undefined) {
        args.push('-t', String(clipDuration));
    }
    if (clipStart !== undefined || clipDuration !== undefined) {
        args.push('-avoid_negative_ts', 'make_zero');
    }

    args.push('-f', format === 'mkv' ? 'matroska' : format, 'pipe:3');

    await render(res, streamInfo, args);
}

const convertAudio = async (streamInfo, res) => {
    const isLossless = streamInfo.audioFormat === 'wav' || streamInfo.audioFormat === 'flac';
    const clipStart = getClipStart(streamInfo);
    const clipDuration = getClipDuration(streamInfo);
    const args = [
        ...(clipStart !== undefined ? ['-ss', String(clipStart)] : []),
        '-i', streamInfo.urls,
        '-vn',
        ...(streamInfo.audioCopy
            ? ['-c:a', 'copy']
            : isLossless
                ? []
                : ['-b:a', `${streamInfo.audioBitrate}k`]),
    ];

    if (streamInfo.audioFormat === 'mp3' && streamInfo.audioBitrate === '8') {
        args.push('-ar', '12000');
    }

    if (streamInfo.audioFormat === 'opus' && !streamInfo.audioCopy) {
        args.push('-vbr', 'off');
    }

    // the ipod muxer can't write to a pipe without fragmenting. on long
    // audio-only input, frag_keyframe output doesn't decode cleanly,
    // so fragment by duration (1s) instead
    if (streamInfo.audioFormat === 'm4a') {
        args.push('-movflags', 'empty_moov', '-frag_duration', '1000000');
    }

    if (streamInfo.metadata) {
        args.push(...convertMetadataToFFmpeg(streamInfo.metadata));
    }

    if (clipDuration !== undefined) {
        args.push('-t', String(clipDuration));
    }

    args.push(
        '-f',
        streamInfo.audioFormat === 'm4a' ? 'ipod' : streamInfo.audioFormat,
        'pipe:3',
    );

    await render(
        res,
        streamInfo,
        args,
        estimateAudioMultiplier(streamInfo) * 1.1,
    );
}

const convertGif = async (streamInfo, res) => {
    const clipStart = getClipStart(streamInfo);
    const clipDuration = getClipDuration(streamInfo);
    const args = [
        ...(clipStart !== undefined ? ['-ss', String(clipStart)] : []),
        '-i', streamInfo.urls,

        '-vf',
        'scale=-1:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
        '-loop', '0',

        ...(clipDuration !== undefined ? ['-t', String(clipDuration)] : []),
        '-f', 'gif', 'pipe:3',
    ];

    await render(
        res,
        streamInfo,
        args,
        60,
    );
}

export default {
    remux,
    convertAudio,
    convertGif,
}
