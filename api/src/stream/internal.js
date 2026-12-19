import { request } from "undici";
import { Readable } from "node:stream";
import { closeRequest, closeResponse, getHeaders, pipe } from "./shared.js";
import { describeError, logEvent } from "../misc/event-log.js";
import { handleHlsPlaylist, isHlsResponse, probeInternalHLSTunnel } from "./internal-hls.js";

const CHUNK_SIZE = BigInt(8e6); // 8 MB
const min = (a, b) => a < b ? a : b;

const serviceNeedsChunks = new Set(["youtube", "vk"]);

// All segments of an HLS download share one controller. Log each kind of
// failure once per download, or a dead playlist would print thousands of lines.
const loggedFailures = new WeakMap();

const logFailure = (streamInfo, stage, status, error) => {
    const { controller, service } = streamInfo;
    if (controller) {
        const seen = loggedFailures.get(controller) ?? new Set();
        if (seen.has(`${stage} ${status}`)) return;
        loggedFailures.set(controller, seen.add(`${stage} ${status}`));
    }
    logEvent('stream', {
        svc: service, stage, status,
        ...(error && describeError(error, [streamInfo.url])),
    });
}

function responseRangeLength(response, start, end, size) {
    if (response.statusCode === 200 && start === 0n) return size;

    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers['content-range']);
    if (response.statusCode !== 206 || !range) return 0n;

    const first = BigInt(range[1]);
    const last = BigInt(range[2]);
    if (first !== start || last < first || last > end) return 0n;
    if (range[3] !== '*' && BigInt(range[3]) !== size) return 0n;
    return last - first + 1n;
}

async function* readChunks(streamInfo, size) {
    let read = 0n;
    while (read < size) {
        if (streamInfo.controller.signal.aborted) {
            throw new Error("controller aborted");
        }

        const end = min(read + CHUNK_SIZE, size) - 1n;
        let chunk, attempts = 0;
        while (true) {
            chunk = await request(streamInfo.url, {
                headers: {
                    ...getHeaders(streamInfo.service),
                    Range: `bytes=${read}-${end}`
                },
                dispatcher: streamInfo.dispatcher,
                signal: streamInfo.controller.signal,
                maxRedirections: 4
            });

            if (chunk.statusCode === 403 && streamInfo.transplant && attempts++ < 3) {
                await chunk.body.dump();
                await streamInfo.transplant(streamInfo.dispatcher);
                continue;
            }

            if (chunk.statusCode !== 200 && chunk.statusCode !== 206) {
                await chunk.body.dump();
                throw Object.assign(
                    new Error(`media request failed with status ${chunk.statusCode}`),
                    { status: chunk.statusCode }
                );
            }

            break;
        }

        const length = responseRangeLength(chunk, read, end, size);
        const contentLength = chunk.headers['content-length'];
        if (!length || (contentLength != null && BigInt(contentLength) !== length)) {
            await chunk.body.dump();
            throw new Error("unexpected media response range");
        }

        let remaining = length;
        for await (const data of chunk.body) {
            remaining -= BigInt(data.length);
            if (remaining < 0n) throw new Error("media response exceeds its range");
            yield data;
        }
        if (remaining !== 0n) throw new Error("incomplete media response range");
        read += length;
    }
}

async function handleChunkedStream(streamInfo, res) {
    const { signal } = streamInfo.controller;
    const cleanup = (error) => {
        if (error && !signal.aborted) logFailure(streamInfo, 'chunk', error.status, error);
        if (!res.headersSent) {
            res.removeHeader('content-length');
            res.removeHeader('content-type');
        }
        if (!res.destroyed) closeResponse(res);
        closeRequest(streamInfo.controller);
    };

    res.once('close', () => closeRequest(streamInfo.controller));
    if (res.destroyed) return cleanup();

    let req;
    try {
        for (let attempts = 0; ; attempts++) {
            req = await fetch(streamInfo.url, {
                headers: getHeaders(streamInfo.service),
                method: 'HEAD',
                dispatcher: streamInfo.dispatcher,
                signal
            });

            streamInfo.url = req.url;
            if (req.status !== 403 || !streamInfo.transplant || attempts >= 3) break;
            await streamInfo.transplant(streamInfo.dispatcher);
        }

        const size = BigInt(req.headers.get('content-length'));

        if (req.status !== 200 || !size) {
            logFailure(streamInfo, 'chunk-head', req.status);
            return cleanup();
        }

        const generator = readChunks(streamInfo, size);

        const abortGenerator = () => {
            generator.return();
            signal.removeEventListener('abort', abortGenerator);
        }

        signal.addEventListener('abort', abortGenerator);

        const stream = Readable.from(generator);

        for (const headerName of ['content-type', 'content-length']) {
            const headerValue = req.headers.get(headerName);
            if (headerValue) res.setHeader(headerName, headerValue);
        }

        pipe(stream, res, cleanup);
    } catch (error) {
        if (!signal.aborted) logFailure(streamInfo, 'chunk-head', req?.status, error);
        cleanup();
    }
}

async function handleGenericStream(streamInfo, res) {
    const client = new AbortController();
    const signal = AbortSignal.any([streamInfo.controller.signal, client.signal]);
    res.once('close', () => client.abort());
    let status;
    const cleanup = (error) => {
        if (error && !signal.aborted) logFailure(streamInfo, 'media', status, error);
        if (res.destroyed || res.writableEnded) return;
        if (!error) return res.end();
        res.removeHeader('content-length');
        res.removeHeader('transfer-encoding');
        closeResponse(res);
    };

    try {
        if (res.destroyed) return;
        const fileResponse = await request(streamInfo.url, {
            headers: {
                ...Object.fromEntries(streamInfo.headers),
                host: undefined
            },
            dispatcher: streamInfo.dispatcher,
            signal,
            maxRedirections: 16
        });

        status = fileResponse.statusCode;
        res.status(status);
        fileResponse.body.on('error', () => {});

        const url = fileResponse.context?.history?.at(-1)?.href ?? streamInfo.url;
        const responseInfo = { ...streamInfo, url };
        const isHls = isHlsResponse(fileResponse, responseInfo);

        for (const [ name, value ] of Object.entries(fileResponse.headers)) {
            if (!isHls || name.toLowerCase() !== 'content-length') {
                res.setHeader(name, value);
            }
        }

        if (fileResponse.statusCode < 200 || fileResponse.statusCode > 299) {
            logFailure(streamInfo, 'media', status);
            fileResponse.body.destroy();
            res.removeHeader('content-length');
            res.removeHeader('transfer-encoding');
            return cleanup();
        }

        if (isHls) {
            await handleHlsPlaylist(responseInfo, fileResponse, res);
        } else {
            pipe(fileResponse.body, res, cleanup);
        }
    } catch (error) {
        if (!signal.aborted) logFailure(streamInfo, 'media', status, error);
        client.abort();
        cleanup(error);
    }
}

export function internalStream(streamInfo, res) {
    if (streamInfo.headers) {
        streamInfo.headers.delete('icy-metadata');
    }

    if (serviceNeedsChunks.has(streamInfo.service) && !streamInfo.isHLS) {
        return handleChunkedStream(streamInfo, res);
    }

    return handleGenericStream(streamInfo, res);
}

export async function probeInternalTunnel(streamInfo, parentSignal) {
    let status;
    try {
        const timeout = AbortSignal.timeout(3000);
        const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
        const headers = {
            ...Object.fromEntries(streamInfo.headers || []),
            ...getHeaders(streamInfo.service),
            host: undefined,
            range: undefined
        };

        if (streamInfo.isHLS) {
            // awaited so a probe rejection (e.g. the 3s timeout) is caught
            // here instead of failing the download that asked for an estimate
            return await probeInternalHLSTunnel({
                ...streamInfo,
                signal,
                headers
            });
        }

        const response = await request(streamInfo.url, {
            method: 'HEAD',
            headers,
            dispatcher: streamInfo.dispatcher,
            signal,
            maxRedirections: 16
        });

        status = response.statusCode;
        if (status !== 200)
            throw "status is not 200 OK";

        const size = +response.headers['content-length'];
        if (isNaN(size))
            throw "content-length is not a number";

        return size;
    } catch (error) {
        // the estimate is optional, and is dropped once the download has begun
        if (!parentSignal?.aborted) logFailure(streamInfo, 'size-probe', status, error);
    }
}
