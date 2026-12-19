import HLS from "hls-parser";
import { createInternalStream } from "./manage.js";
import { request } from "undici";

function resolveURI(uri, base, service) {
    const url = new URL(uri, base);

    // loom signs the playlist for the whole folder, but the
    // links inside of it don't include the signature
    if (service === 'loom' && !url.search) {
        url.search = new URL(base).search;
    }

    return url;
}

function transformObject(streamInfo, hlsObject) {
    if (hlsObject === undefined) {
        return (object) => transformObject(streamInfo, object);
    }

    const fullUrl = resolveURI(hlsObject.uri, streamInfo.url, streamInfo.service);

    if (fullUrl.hostname !== '127.0.0.1') {
        hlsObject.uri = createInternalStream(fullUrl.toString(), streamInfo);

        if (hlsObject.map) {
            hlsObject.map = transformObject(streamInfo, hlsObject.map);
        }
    }

    return hlsObject;
}

function transformMasterPlaylist(streamInfo, hlsPlaylist) {
    const makeInternalStream = transformObject(streamInfo);

    const makeInternalVariants = (variant) => {
        variant = transformObject(streamInfo, variant);
        variant.video = variant.video.map(makeInternalStream);
        variant.audio = variant.audio.map(makeInternalStream);
        return variant;
    };
    hlsPlaylist.variants = hlsPlaylist.variants.map(makeInternalVariants);

    return hlsPlaylist;
}

function transformMediaPlaylist(streamInfo, hlsPlaylist) {
    const makeInternalSegments = transformObject(streamInfo);
    hlsPlaylist.segments = hlsPlaylist.segments.map(makeInternalSegments);
    hlsPlaylist.prefetchSegments = hlsPlaylist.prefetchSegments.map(makeInternalSegments);
    return hlsPlaylist;
}

const HLS_MIME_TYPES = ["application/vnd.apple.mpegurl", "audio/mpegurl", "application/x-mpegurl"];

export function isHlsResponse(req, streamInfo) {
    const mime = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    return HLS_MIME_TYPES.includes(mime)
        // bluesky's cdn responds with wrong content-type for the hls playlist,
        // so we enforce it here until they fix it
        || (streamInfo.service === 'bsky' && new URL(streamInfo.url).pathname.endsWith('.m3u8'));
}

export async function handleHlsPlaylist(streamInfo, req, res) {
    let hlsPlaylist = await req.body.text();
    hlsPlaylist = HLS.parse(hlsPlaylist);

    hlsPlaylist = hlsPlaylist.isMasterPlaylist
        ? transformMasterPlaylist(streamInfo, hlsPlaylist)
        : transformMediaPlaylist(streamInfo, hlsPlaylist);

    hlsPlaylist = HLS.stringify(hlsPlaylist);

    // the playlist body has been rewritten, so response headers copied
    // from upstream no longer describe what we're sending. this matters
    // to ffmpeg: it detects m3u8 playlists by url extension or by
    // content-type, and it trusts content-range when figuring out the
    // size of the response. upstream headers (e.g. bluesky's cdn serves
    // playlists as application/octet-stream) made it refuse to parse
    // the playlist and output nothing, so we replace them all here.
    res.status(200);
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    for (const name of [
        'transfer-encoding',
        'trailer',
        'connection',
        'keep-alive',
        'content-range',
        'content-encoding',
        'etag',
        'last-modified',
        'accept-ranges',
        'vary'
    ]) {
        res.removeHeader(name);
    }

    res.send(hlsPlaylist);
}

async function getSegmentSize(url, config) {
    const { body, headers, statusCode } = await request(url, {
        ...config,
        headers: { ...config.headers, range: 'bytes=0-0' }
    });

    if (statusCode === 206) {
        const size = /^bytes 0-0\/(\d+)$/i.exec(headers['content-range'])?.[1];
        // The requested range is one byte. Bound draining even if the origin misbehaves.
        await body.dump({ limit: 2 });
        return Number(size);
    }

    // Origins can ignore Range. Use the full length from the headers if they
    // supply it, and cancel the body even if the length is unknown.
    body.on('error', () => {}).destroy();
    return statusCode === 200 ? Number(headers['content-length']) : NaN;
}

export async function probeInternalHLSTunnel(streamInfo) {
    const { url, headers, dispatcher, signal } = streamInfo;

    // remove all falsy headers
    Object.keys(headers).forEach(key => {
        if (!headers[key]) delete headers[key];
    });

    const config = { headers, dispatcher, signal, maxRedirections: 16 };
    const manifestResponse = await fetch(url, config);
    if (!manifestResponse.ok) {
        await manifestResponse.body?.cancel();
        return -1;
    }

    const manifest = HLS.parse(await manifestResponse.text());
    const segments = manifest.segments.filter(
        segment => segment.uri && segment.duration > 0 && !segment.gap
    );
    const sampleCount = Math.min(5, segments.length);
    const sizeRequests = new Map();
    const samples = await Promise.allSettled(
        Array.from({ length: sampleCount }, async (_, index) => {
            const segment = segments[Math.floor((index + 0.5) * segments.length / sampleCount)];
            let size = segment.byterange?.length;
            if (size === undefined) {
                const segmentUrl = resolveURI(segment.uri, manifestResponse.url, streamInfo.service).href;
                if (!sizeRequests.has(segmentUrl)) {
                    sizeRequests.set(segmentUrl, getSegmentSize(segmentUrl, config));
                }
                size = await sizeRequests.get(segmentUrl);
            }
            return { size, duration: segment.duration };
        })
    );

    let sampledBytes = 0, sampledDuration = 0;
    for (const sample of samples) {
        if (sample.status !== 'fulfilled') continue;
        const { size, duration } = sample.value;
        if (!Number.isFinite(size) || size <= 0) continue;
        sampledBytes += size;
        sampledDuration += duration;
    }
    if (!sampledDuration) return -1;

    const totalDuration = segments.reduce((acc, segment) => acc + segment.duration, 0);
    return sampledBytes * (totalDuration / sampledDuration);
}
