import { resolveRedirectingURL } from "../url.js";
import { genericUserAgent } from "../../config.js";
import { createStream } from "../../stream/manage.js";

const SPOTLIGHT_VIDEO_REGEX = /<meta property="og:video" content="([^"]+)"/;
// highlights have a uuid, snaps of the current story don't
const UUID_REGEX = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const PAGE_DATA_REGEX = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;

const isMediaURL = (url) =>
    URL.canParse(url) && new URL(url).hostname.endsWith(".sc-cdn.net");

async function getSpotlight(id) {
    const html = await fetch(`https://www.snapchat.com/spotlight/${id}`, {
        headers: { 'user-agent': genericUserAgent }
    }).then((r) => r.text()).catch(() => null);

    if (!html) {
        return { error: "fetch.fail" };
    }

    const videoURL = html.match(SPOTLIGHT_VIDEO_REGEX)?.[1].replaceAll("&amp;", "&");

    if (isMediaURL(videoURL)) {
        return {
            urls: videoURL,
            filename: `snapchat_${id}.mp4`,
            audioFilename: `snapchat_${id}_audio`
        }
    }
}

// finds the end of the json object that starts at the given position,
// or of the one around it with a depth of 1
function findObjectEnd(text, start, depth = 0) {
    let inString = false;

    for (let i = start; i < text.length; i++) {
        const char = text[i];
        if (inString) {
            if (char === "\\") i++;
            else if (char === '"') inString = false;
        } else if (char === '"') {
            inString = true;
        } else if (char === "{") {
            depth++;
        } else if (char === "}" && --depth === 0) {
            return i + 1;
        }
    }

    return text.length;
}

// a profile has the current story (if there is one) and then its highlights,
// each with a "sequence" of all snaps. the id is in the "tile" after it,
// or in the same object on the page of a single highlight
function getStories(html) {
    const data = [...html.matchAll(PAGE_DATA_REGEX)].map(([, part]) => JSON.parse(part)).join("");
    const stories = [];

    for (const { index } of data.matchAll(/(?<="sequence":)\{"items":/g)) {
        const sequenceEnd = findObjectEnd(data, index);
        const storyEnd = findObjectEnd(data, sequenceEnd, 1);
        try {
            const snaps = JSON.parse(data.slice(index, sequenceEnd)).items
                .filter(snap => isMediaURL(snap.src));
            const id = data.slice(sequenceEnd, storyEnd).match(/"storyId":"([^"]+)"/)?.[1]
                || data.slice(storyEnd, storyEnd + 500).match(/^,"tile":\{"id":"([^"]+)"/)?.[1];
            if (snaps.length) stories.push({ id, snaps });
        } catch {
            // an incomplete story doesn't affect the others
        }
    }

    return stories;
}

async function getStory(username, storyId, alwaysProxy) {
    let path = `@${username}`;
    if (storyId) path += UUID_REGEX.test(storyId) ? `/highlight/${storyId}` : `/${storyId}`;

    const html = await fetch(`https://www.snapchat.com/${path}`, {
        headers: { 'user-agent': genericUserAgent }
    })
    .then((r) => r.text())
    .catch(() => null);

    if (!html) {
        return { error: "fetch.fail" };
    }

    const stories = getStories(html);

    if (storyId) {
        const snap = stories.flatMap(story => story.snaps).find(snap => snap.id === storyId);
        if (snap?.kind === "image") {
            return {
                urls: snap.src,
                filename: `snapchat_${storyId}.jpg`,
                isPhoto: true
            }
        }

        if (snap) {
            return {
                urls: snap.src,
                filename: `snapchat_${storyId}.mp4`,
                audioFilename: `snapchat_${storyId}_audio`
            }
        }
    }

    const story = storyId ? stories.find(story => story.id === storyId) : stories[0];
    if (!story) return;

    return {
        picker: story.snaps.map((snap, i) => {
            const snapType = snap.kind === "image" ? "photo" : "video";
            const snapExt = snapType === "video" ? "mp4" : "jpg";

            const proxy = createStream({
                service: "snapchat",
                type: "proxy",
                url: snap.src,
                filename: `snapchat_${username}_${i + 1}.${snapExt}`,
            });

            let thumb;
            if (snapType === "photo") {
                thumb = proxy;
            } else if (isMediaURL(snap.posterSrc)) {
                thumb = createStream({
                    service: "snapchat",
                    type: "proxy",
                    url: snap.posterSrc,
                });
            }

            return {
                type: snapType,
                url: alwaysProxy ? proxy : snap.src,
                thumb,
            }
        })
    }
}

export default async function (obj) {
    let params = obj;
    if (obj.shortLink) {
        params = await resolveRedirectingURL(`https://t.snapchat.com/${obj.shortLink}`);
    }

    if (params?.spotlightId) {
        const result = await getSpotlight(params.spotlightId);
        if (result) return result;
    } else if (params?.username) {
        const result = await getStory(params.username, params.storyId, obj.alwaysProxy);
        if (result) return result;
    }

    return { error: "fetch.fail" };
}
