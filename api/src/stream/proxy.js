import { Agent, request } from "undici";
import { create as contentDisposition } from "content-disposition-header";

import { destroyInternalStream } from "./manage.js";
import { getHeaders, closeRequest, closeResponse, pipe } from "./shared.js";
import { describeError, getCompletion, logEvent } from "../misc/event-log.js";

const defaultAgent = new Agent();

export default async function (streamInfo, res) {
    const abortController = new AbortController();
    const cleanup = () => {
        closeRequest(abortController);
        destroyInternalStream(streamInfo.urls);
    };
    let status;
    const logFailure = (error) => logEvent('stream', {
        req: res.req?._logId, svc: streamInfo.service, stage: 'proxy', status,
        ...(error && describeError(error, [streamInfo.urls, streamInfo.filename])),
    });
    const shutdown = (error) => {
        // a client that went away is not a failure
        const clientLeft = res.destroyed && getCompletion(res) === 'cancelled';
        if (error && !clientLeft && !abortController.signal.aborted) logFailure(error);
        cleanup();
        closeResponse(res);
    };

    try {
        const { body: stream, headers, statusCode } = await request(streamInfo.urls, {
            headers: {
                ...getHeaders(streamInfo.service),
                Range: streamInfo.range
            },
            signal: abortController.signal,
            maxRedirections: 16,
            dispatcher: defaultAgent,
        });
        status = statusCode;

        if ((statusCode !== 200 && statusCode !== 206) || headers['content-length'] === '0') {
            logFailure();
            cleanup();
            return res.status(statusCode >= 400 ? statusCode : 502)
                .type('text/plain').send('The source did not return a downloadable file.');
        }

        res.status(statusCode);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Content-Disposition', contentDisposition(streamInfo.filename));
        for (const headerName of ['accept-ranges', 'content-type', 'content-length', 'content-range']) {
            if (headers[headerName]) {
                res.setHeader(headerName, headers[headerName]);
            }
        }

        pipe(stream, res, shutdown);
    } catch (error) {
        shutdown(error);
    }
}
