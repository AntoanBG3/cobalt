import proxy from "./proxy.js";
import ffmpeg from "./ffmpeg.js";
import captions from "./captions.js";

import { closeResponse } from "./shared.js";
import { internalStream } from "./internal.js";
import { destroyInternalStream } from "./manage.js";

export default async function(res, streamInfo) {
    try {
        const proxyURL = streamInfo.type === 'proxy' ? streamInfo.urls : null;
        const { subtitles } = streamInfo;
        if (proxyURL || subtitles) {
            const release = () => {
                if (proxyURL) destroyInternalStream(proxyURL);
                if (subtitles) destroyInternalStream(subtitles);
            };
            if (res.destroyed) {
                release();
                if (!proxyURL) [streamInfo.urls].flat().forEach(destroyInternalStream);
                return;
            } else {
                res.once('close', release);
            }
        }

        switch (streamInfo.type) {
            case "proxy":
                return await proxy(streamInfo, res);

            case "captions":
                return await captions(streamInfo, res);

            case "internal":
                return await internalStream(streamInfo.data, res);

            case "merge":
            case "remux":
            case "mute":
                return await ffmpeg.remux(streamInfo, res);

            case "audio":
                return await ffmpeg.convertAudio(streamInfo, res);

            case "gif":
                return await ffmpeg.convertGif(streamInfo, res);
        }

        closeResponse(res);
    } catch {
        closeResponse(res);
    }
}
