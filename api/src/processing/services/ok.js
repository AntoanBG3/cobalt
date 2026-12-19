import { genericUserAgent, env } from "../../config.js";

const resolutions = {
    "ultra": "2160",
    "quad": "1440",
    "full": "1080",
    "hd": "720",
    "sd": "480",
    "low": "360",
    "lowest": "240",
    "mobile": "144"
}

export default async function(o) {
    let quality = o.quality === "max" ? "2160" : o.quality;

    // some requests are sent to a login page at random, so try again a few times
    let html, videoData;
    for (let i = 0; i < 4 && !videoData; i++) {
        const response = await fetch(`https://ok.ru/video/${o.id}`, {
            headers: { "user-agent": genericUserAgent }
        }).catch(() => {});

        html = await response?.text().catch(() => {});
        videoData = html?.match(/<div data-module="OKVideo" .*? data-options="({.*?})"( .*?)>/)
                        ?.[1]
                        ?.replaceAll("&quot;", '"');

        if (!response?.url.includes("/vkidAutologin")) break;
    }

    if (!html) return { error: "fetch.fail" };

    if (!videoData) {
        return { error: "fetch.empty" };
    }

    // the metadata used to be a json string inside of the json
    const { metadata } = JSON.parse(videoData).flashvars;
    videoData = typeof metadata === "string" ? JSON.parse(metadata) : metadata;

    if (videoData.provider !== "UPLOADED_ODKL")
        return { error: "link.unsupported" };

    if (videoData.movie.isLive || videoData.movie.is_live)
        return { error: "content.video.live" };

    if (videoData.movie.duration > env.durationLimit)
        return { error: "content.too_long" };

    let videos = videoData.videos.filter(v => !v.disallowed);
    let bestVideo = videos.find(v => resolutions[v.name] === quality) || videos[videos.length - 1];

    let fileMetadata = {
        title: videoData.movie.title.trim(),
        author: (videoData.author?.name || videoData.compilationTitle)?.trim(),
    }

    if (bestVideo) return {
        urls: bestVideo.url,
        filenameAttributes: {
            service: "ok",
            id: o.id,
            title: fileMetadata.title,
            author: fileMetadata.author,
            resolution: `${resolutions[bestVideo.name]}p`,
            qualityLabel: `${resolutions[bestVideo.name]}p`,
            extension: "mp4"
        }
    }

    return { error: "fetch.empty" }
}
