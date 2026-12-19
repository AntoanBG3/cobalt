import { Agent, request } from "undici";
import { create as contentDisposition } from "content-disposition-header";

import { destroyInternalStream } from "./manage.js";
import { getHeaders, closeRequest, closeResponse, pipe } from "./shared.js";

const defaultAgent = new Agent();

export default async function (streamInfo, res) {
    const abortController = new AbortController();
    const cleanup = () => {
        closeRequest(abortController);
        destroyInternalStream(streamInfo.urls);
    };
    const shutdown = () => {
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

        if ((statusCode !== 200 && statusCode !== 206) || headers['content-length'] === '0') {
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
    } catch {
        shutdown();
    }
}
