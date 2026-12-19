import { genericUserAgent } from "../../config.js";
import { resolveRedirectingURL } from "../url.js";

const videoRegex = /"url":"(https:\/\/v1\.pinimg\.com\/videos\/[^"]+)"/g;
const playlistRegex = /"url":"https:\/\/v1\.pinimg\.com\/videos\/\w+\/hls\/([^"]+)\.m3u8"/;
const imageRegex = /(https:\/\/i\.pinimg\.com\/(originals|\d+x)\/[^"'\s\\<>]+\.(?:jpe?g|png|gif|webp))/gi;
const previewRegex = /<meta[^>]*\bog:image"[^>]*>/i;
const notFoundRegex = /"__typename"\s*:\s*"PinNotFound"/;

function rankImage(url, sizeBucket) {
    if (sizeBucket.toLowerCase() === "originals") return Number.MAX_SAFE_INTEGER;
    return parseInt(sizeBucket, 10) || 0;
}

function getImageHash(url) {
    return url.split("/").pop().split(".")[0];
}

function getExtension(url) {
    const match = url.match(/\.(jpe?g|png|gif|webp)(?:\?|$)/i);
    if (!match) return "jpg";
    const ext = match[1].toLowerCase();
    return ext === "jpeg" ? "jpg" : ext;
}

export default async function(o) {
    let id = o.id;

    if (!id && o.shortLink) {
        const patternMatch = await resolveRedirectingURL(
            `https://api.pinterest.com/url_shortener/${o.shortLink}/redirect/`,
            o.dispatcher
        );
        id = patternMatch?.id;
    }

    if (!id) return { error: "fetch.fail" };
    if (id.includes("--")) id = id.split("--")[1];
    if (!id) return { error: "fetch.fail" };

    const html = await fetch(`https://www.pinterest.com/pin/${id}/`, {
        headers: { "user-agent": genericUserAgent },
        dispatcher: o.dispatcher,
    }).then(r => r.text()).catch(() => {});

    if (!html) return { error: "fetch.fail" };

    const invalidPin = html.match(notFoundRegex);
    if (invalidPin) return { error: "fetch.empty" };

    // only existing pins have a preview. without one, everything
    // on the page belongs to other pins
    const preview = html.match(previewRegex)?.[0].match(imageRegex)?.[0];
    if (!preview) return { error: "fetch.empty" };

    let videoLink = [...html.matchAll(videoRegex)]
                    .map(([, link]) => link)
                    .find(a => a.endsWith('.mp4'));

    // some responses only include the playlist of the video,
    // but the mp4 is available at a matching address
    const playlist = !videoLink && html.match(playlistRegex)?.[1];
    if (playlist) {
        const link = `https://v1.pinimg.com/videos/mc/720p/${playlist}.mp4`;
        const exists = await fetch(link, {
            method: "HEAD",
            headers: { "user-agent": genericUserAgent },
            dispatcher: o.dispatcher,
        }).then(r => r.ok).catch(() => false);

        if (exists) videoLink = link;
    }

    if (videoLink) return {
        urls: videoLink,
        filename: `pinterest_${id}.mp4`,
        audioFilename: `pinterest_${id}_audio`
    }

    // the page also includes images of other pins, so only pick
    // between different sizes of the image that belongs to this one
    const images = [...html.matchAll(imageRegex)];
    const imageCandidates = images
        .filter(([, link]) => getImageHash(link) === getImageHash(preview))
        .map(([, link, bucket]) => ({ link, rank: rankImage(link, bucket) }))
        .sort((a, b) => b.rank - a.rank);

    const imageLink = imageCandidates[0].link;
    const imageType = getExtension(imageLink);

    return {
        urls: imageLink,
        isPhoto: true,
        filename: `pinterest_${id}.${imageType}`
    }
}
