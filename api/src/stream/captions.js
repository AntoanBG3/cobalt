import { Agent, request } from "undici";
import { create as contentDisposition } from "content-disposition-header";

import { closeRequest, closeResponse } from "./shared.js";
import { destroyInternalStream } from "./manage.js";
import { convertCaptions, mergeCaptionSegments } from "../processing/helpers/caption-formats.js";

const defaultAgent = new Agent();
const maxCaptionSize = 8 * 1024 * 1024;

const contentTypes = {
    srt: "application/x-subrip; charset=utf-8",
    txt: "text/plain; charset=utf-8",
};

export default async function captions(streamInfo, res) {
    const abortController = new AbortController();
    const signal = AbortSignal.any([abortController.signal, AbortSignal.timeout(20000)]);
    const urls = [streamInfo.urls].flat();
    const cleanup = () => {
        closeRequest(abortController);
        urls.forEach(destroyInternalStream);
    };
    res.once("close", cleanup);
    res.once("error", cleanup);

    try {
        if (res.destroyed) return;
        const segments = [];
        let size = 0;
        for (const url of urls) {
            const response = await request(url, {
                signal,
                maxRedirections: 4,
                dispatcher: defaultAgent,
            });

            if (response.statusCode < 200 || response.statusCode > 299) {
                return closeResponse(res);
            }

            const declaredSize = Number(response.headers["content-length"]);
            if (size + declaredSize > maxCaptionSize) {
                res.status(413).end();
                return;
            }

            const chunks = [];
            for await (const chunk of response.body) {
                size += chunk.length;
                if (size > maxCaptionSize) {
                    res.status(413).end();
                    return;
                }
                chunks.push(chunk);
            }
            segments.push(Buffer.concat(chunks).toString("utf8"));
        }

        const body = convertCaptions(
            segments.length === 1 ? segments[0] : mergeCaptionSegments(segments),
            streamInfo.captionFormat
        );

        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Content-Disposition", contentDisposition(streamInfo.filename));
        // WebKit can preview a text attachment opened by a download link.
        const type = res.req.get("Sec-Fetch-Mode") === "navigate"
            ? "application/octet-stream"
            : contentTypes[streamInfo.captionFormat];
        res.vary("Sec-Fetch-Mode");
        res.setHeader("Content-Type", type);
        res.setHeader("Content-Length", Buffer.byteLength(body));
        res.status(200).send(body);
    } catch {
        if (!res.destroyed) closeResponse(res);
    } finally {
        cleanup();
        res.off("close", cleanup);
        res.off("error", cleanup);
    }
}
