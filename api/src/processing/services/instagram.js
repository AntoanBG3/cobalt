import { randomBytes } from "node:crypto";
import { resolveRedirectingURL } from "../url.js";
import { genericUserAgent } from "../../config.js";
import { createStream } from "../../stream/manage.js";
import { getCookie, updateCookie } from "../cookie/manager.js";

const commonHeaders = {
    "user-agent": genericUserAgent,
    "sec-gpc": "1",
    "sec-fetch-site": "same-origin",
    "x-ig-app-id": "936619743392459"
}

const mobileHeaders = {
    "x-ig-app-locale": "en_US",
    "x-ig-device-locale": "en_US",
    "x-ig-mapped-locale": "en_US",
    "user-agent": "Instagram 275.0.0.27.98 Android (33/13; 280dpi; 720x1423; Xiaomi; Redmi 7; onclite; qcom; en_US; 458229237)",
    "accept-language": "en-US",
    "x-fb-http-engine": "Liger",
    "x-fb-client-ip": "True",
    "x-fb-server-cluster": "True",
    "content-length": "0",
}

const embedHeaders = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    "Accept-Language": "en-GB,en;q=0.9",
    "Cache-Control": "max-age=0",
    "Dnt": "1",
    "Priority": "u=0, i",
    "Sec-Ch-Ua": 'Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": "macOS",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
    "User-Agent": genericUserAgent,
}

const cachedDtsg = {
    value: '',
    expiry: 0
}

const getNumberFromQuery = (name, data) => {
    const s = data?.match(new RegExp(name + '=(\\d+)'))?.[1];
    if (+s) return +s;
}

const getObjectFromEntries = (name, data) => {
    const obj = data?.match(new RegExp('\\["' + name + '",.*?,({.*?}),\\d+\\]'))?.[1];
    return obj && JSON.parse(obj);
}

const pickLargestCandidate = (candidates) => {
    if (!Array.isArray(candidates) || !candidates.length) return;
    return candidates.reduce((best, cur) => {
        const bestArea = (best?.width || 0) * (best?.height || 0);
        const curArea = (cur?.width || 0) * (cur?.height || 0);
        return curArea > bestArea ? cur : best;
    });
}

const pickLargestDisplayUrl = (node) => {
    if (Array.isArray(node?.display_resources) && node.display_resources.length) {
        const largest = node.display_resources.reduce((best, cur) => {
            const bestArea = (best?.config_width || 0) * (best?.config_height || 0);
            const curArea = (cur?.config_width || 0) * (cur?.config_height || 0);
            return curArea > bestArea ? cur : best;
        });
        if (largest?.src) return largest.src;
    }
    return node?.display_url;
}

const reservedProfileUsernames = new Set([
    "p", "tv", "reel", "reels", "stories", "share", "_u",
    "explore", "accounts", "direct", "about", "legal",
    "developer", "api", "graphql", "static", "oauth",
    "challenge", "download", "directory", "lite", "web",
    "session", "emails", "nametag", "create", "your_activity",
]);

const isValidProfileUsername = (username) =>
    typeof username === "string" &&
    /^[a-zA-Z0-9._]{1,30}$/.test(username) &&
    !/^\.+$/.test(username) &&
    !reservedProfileUsernames.has(username.toLowerCase());

const isHttpUrl = (value) =>
    typeof value === "string" && /^https?:\/\//i.test(value);

const extractProfilePic = (user) => {
    if (!user || typeof user !== "object") return;
    const hdInfo = user.hd_profile_pic_url_info;
    const hdVersions = Array.isArray(user.hd_profile_pic_versions)
        ? user.hd_profile_pic_versions.filter(c => isHttpUrl(c?.url))
        : [];
    if (isHttpUrl(hdInfo?.url)) {
        const hdArea = (hdInfo.width || 0) * (hdInfo.height || 0);
        const largestVersion = pickLargestCandidate(hdVersions);
        const versionArea = (largestVersion?.width || 0) * (largestVersion?.height || 0);
        if (!hdArea || hdArea >= versionArea) {
            return { url: hdInfo.url, quality: 3 };
        }
        return { url: largestVersion.url, quality: 3 };
    }
    const largestVersion = pickLargestCandidate(hdVersions);
    if (isHttpUrl(largestVersion?.url)) {
        return { url: largestVersion.url, quality: 3 };
    }
    if (isHttpUrl(user.profile_pic_url_hd)) {
        return { url: user.profile_pic_url_hd, quality: 2 };
    }
    if (isHttpUrl(user.profile_pic_url)) {
        return { url: user.profile_pic_url, quality: 1 };
    }
}

const extractJsonObjectAfterKey = (text, key) => {
    if (typeof text !== "string") return;
    const marker = `"${key}":`;
    let searchFrom = 0;
    while (searchFrom < text.length) {
        const start = text.indexOf(marker, searchFrom);
        if (start === -1) return;
        let open = start + marker.length;
        while (open < text.length && /\s/.test(text[open])) open++;
        if (text[open] !== "{") {
            searchFrom = open;
            continue;
        }
        let depth = 0, inStr = false, esc = false;
        for (let i = open; i < text.length; i++) {
            const c = text[i];
            if (esc) { esc = false; continue; }
            if (c === "\\") { esc = true; continue; }
            if (c === "\"") { inStr = !inStr; continue; }
            if (!inStr) {
                if (c === "{") depth++;
                else if (c === "}" && --depth === 0) {
                    try {
                        return JSON.parse(text.slice(open, i + 1));
                    } catch {
                        break;
                    }
                }
            }
        }
        searchFrom = open + 1;
    }
}

const extractOgImage = (html) => {
    if (typeof html !== "string") return;
    const match = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (!match?.[1]) return;
    const url = match[1].replaceAll("&amp;", "&");
    if (!isHttpUrl(url) || /\/rsrc\.php\/|static\.cdninstagram\.com/i.test(url)) {
        return;
    }
    return url;
}

export default function instagram(obj) {
    const dispatcher = obj.dispatcher;

    async function findDtsgId(cookie) {
        try {
            if (cachedDtsg.expiry > Date.now()) return cachedDtsg.value;

            const data = await fetch('https://www.instagram.com/', {
                headers: {
                    ...commonHeaders,
                    cookie
                },
                dispatcher
            }).then(r => r.text());

            const token = data.match(/"(?:dtsg":|DTSGInitialData",\[\],){"token":"(.*?)"/)[1];

            cachedDtsg.value = token;
            cachedDtsg.expiry = Date.now() + 86390000;

            if (token) return token;
            return false;
        }
        catch {}
    }

    async function request(url, cookie, method = 'GET', requestData, extraHeaders) {
        let headers = {
            ...commonHeaders,
            'x-ig-www-claim': cookie?._wwwClaim || '0',
            'x-csrftoken': cookie?.values()?.csrftoken,
            ...extraHeaders,
            cookie
        }
        if (method === 'POST') {
            headers['content-type'] = 'application/x-www-form-urlencoded';
        }

        const data = await fetch(url, {
            method,
            headers,
            body: requestData && new URLSearchParams(requestData),
            dispatcher
        });

        if (data.headers.get('X-Ig-Set-Www-Claim') && cookie)
            cookie._wwwClaim = data.headers.get('X-Ig-Set-Www-Claim');

        updateCookie(cookie, data.headers);
        return data.json();
    }

    async function getMediaId(id, { cookie, token } = {}) {
        const oembedURL = new URL('https://i.instagram.com/api/v1/oembed/');
        oembedURL.searchParams.set('url', `https://www.instagram.com/p/${id}/`);

        const oembed = await fetch(oembedURL, {
            headers: {
                ...mobileHeaders,
                ...( token && { authorization: `Bearer ${token}` } ),
                cookie
            },
            dispatcher
        }).then(r => r.json()).catch(() => {});

        return oembed?.media_id;
    }

    async function requestMobileApi(mediaId, { cookie, token } = {}) {
        const mediaInfo = await fetch(`https://i.instagram.com/api/v1/media/${mediaId}/info/`, {
            headers: {
                ...mobileHeaders,
                ...( token && { authorization: `Bearer ${token}` } ),
                cookie
            },
            dispatcher
        }).then(r => r.json()).catch(() => {});

        return mediaInfo?.items?.[0];
    }

    async function requestWebPost(mediaId, cookie, id, alwaysProxy) {
        try {
            const response = await request(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, cookie);
            const item = response?.items?.[0];
            if (!item) return;
            if (item.user?.is_private) return { error: 'content.post.private' };
            if (item.media_type === 2 && !item.video_versions?.length) return;

            const post = extractNewPost(item, id, alwaysProxy);
            if (post?.urls || post?.picker?.length) return post;
        } catch {
            // The embed can still resolve malformed or incomplete web responses.
        }
    }

    async function requestHTML(id, cookie) {
        const data = await fetch(`https://www.instagram.com/p/${id}/embed/captioned/`, {
            headers: {
                ...embedHeaders,
                cookie
            },
            dispatcher
        }).then(r => r.text()).catch(() => {});

        let embedData = JSON.parse(data?.match(/"init",\[\],\[(.*?)\]\],/)[1]);

        if (!embedData || !embedData?.contextJSON) return false;

        embedData = JSON.parse(embedData.contextJSON);

        return embedData;
    }

    async function getGQLParams(id, cookie) {
        const req = await fetch(`https://www.instagram.com/p/${id}/`, {
            headers: {
                ...embedHeaders,
                cookie
            },
            dispatcher
        });

        const html = await req.text();
        const siteData = getObjectFromEntries('SiteData', html);
        const polarisSiteData = getObjectFromEntries('PolarisSiteData', html);
        const webConfig = getObjectFromEntries('DGWWebConfig', html);
        const pushInfo = getObjectFromEntries('InstagramWebPushInfo', html);
        const lsd = getObjectFromEntries('LSD', html)?.token || randomBytes(8).toString('base64url');
        const csrf = getObjectFromEntries('InstagramSecurityConfig', html)?.csrf_token;

        const anon_cookie = [
            csrf && "csrftoken=" + csrf,
            polarisSiteData?.device_id && "ig_did=" + polarisSiteData?.device_id,
            "wd=1280x720",
            "dpr=2",
            polarisSiteData?.machine_id && "mid=" + polarisSiteData.machine_id,
            "ig_nrcb=1"
        ].filter(a => a).join('; ');

        return {
            headers: {
                'x-ig-app-id': webConfig?.appId || '936619743392459',
                'X-FB-LSD': lsd,
                'X-CSRFToken': csrf,
                'X-Bloks-Version-Id': getObjectFromEntries('WebBloksVersioningID', html)?.versioningID,
                'x-asbd-id': 129477,
                cookie: anon_cookie
            },
            body: {
                __d: 'www',
                __a: '1',
                __s: '::' + Math.random().toString(36).substring(2).replace(/\d/g, '').slice(0, 6),
                __hs: siteData?.haste_session || '20126.HYP:instagram_web_pkg.2.1...0',
                __req: 'b',
                __ccg: 'EXCELLENT',
                __rev: pushInfo?.rollout_hash || '1019933358',
                __hsi: siteData?.hsi || '7436540909012459023',
                __dyn: randomBytes(154).toString('base64url'),
                __csr: randomBytes(154).toString('base64url'),
                __user: '0',
                __comet_req: getNumberFromQuery('__comet_req', html) || '7',
                av: '0',
                dpr: '2',
                lsd,
                jazoest: getNumberFromQuery('jazoest', html) || Math.floor(Math.random() * 10000),
                __spin_r: siteData?.__spin_r || '1019933358',
                __spin_b: siteData?.__spin_b || 'trunk',
                __spin_t: siteData?.__spin_t || Math.floor(new Date().getTime() / 1000),
            }
        };
    }

    async function requestGQL(id, cookie) {
        const { headers, body } = await getGQLParams(id, cookie);

        const req = await fetch('https://www.instagram.com/graphql/query', {
            method: 'POST',
            dispatcher,
            headers: {
                ...embedHeaders,
                ...headers,
                cookie,
                'content-type': 'application/x-www-form-urlencoded',
                'X-FB-Friendly-Name': 'PolarisPostActionLoadPostQueryQuery',
            },
            body: new URLSearchParams({
                ...body,
                fb_api_caller_class: 'RelayModern',
                fb_api_req_friendly_name: 'PolarisPostActionLoadPostQueryQuery',
                variables: JSON.stringify({
                    shortcode: id,
                    fetch_tagged_user_count: null,
                    hoisted_comment_id: null,
                    hoisted_reply_id: null
                }),
                server_timestamps: true,
                doc_id: '8845758582119845'
            }).toString()
        });

        return {
            gql_data: await req.json()
                        .then(r => r.data)
                        .catch(() => null)
        };
    }

    async function getErrorContext(id) {
        try {
            const { headers, body } = await getGQLParams(id);

            const req = await fetch('https://www.instagram.com/ajax/bulk-route-definitions/', {
                method: 'POST',
                dispatcher,
                headers: {
                    ...embedHeaders,
                    ...headers,
                    'content-type': 'application/x-www-form-urlencoded',
                    'X-Ig-D': 'www',
                },
                body: new URLSearchParams({
                    'route_urls[0]': `/p/${id}/`,
                    routing_namespace: 'igx_www',
                    ...body
                }).toString()
            });

            const response = await req.text();
            if (response.includes('"tracePolicy":"polaris.privatePostPage"'))
                return { error: 'content.post.private' };

            const [, mediaId, mediaOwnerId] = response.match(
                /"media_id":\s*?"(\d+)","media_owner_id":\s*?"(\d+)"/
            ) || [];

            if (mediaId && mediaOwnerId) {
                const rulingURL = new URL('https://www.instagram.com/api/v1/web/get_ruling_for_media_content_logged_out');
                rulingURL.searchParams.set('media_id', mediaId);
                rulingURL.searchParams.set('owner_id', mediaOwnerId);

                const rulingResponse = await fetch(rulingURL, {
                    headers: {
                        ...headers,
                        ...commonHeaders
                    },
                    dispatcher,
                }).then(a => a.json()).catch(() => ({}));

                if (rulingResponse?.title?.includes('Restricted'))
                    return { error: "content.post.age" };
            }
        } catch {
            return { error: "fetch.fail" };
        }

        return { error: "fetch.empty" };
    }

    function extractOldPost(data, id, alwaysProxy) {
        const shortcodeMedia = data?.gql_data?.shortcode_media || data?.gql_data?.xdt_shortcode_media;
        const sidecar = shortcodeMedia?.edge_sidecar_to_children;

        if (sidecar) {
            const picker = sidecar.edges.filter(e => pickLargestDisplayUrl(e.node))
                .map((e, i) => {
                    const type = e.node?.is_video && e.node?.video_url ? "video" : "photo";
                    const displayUrl = pickLargestDisplayUrl(e.node);

                    let url;
                    if (type === "video") {
                        url = e.node?.video_url;
                    } else if (type === "photo") {
                        url = displayUrl;
                    }

                    let itemExt = type === "video" ? "mp4" : "jpg";

                    let proxyFile;
                    if (alwaysProxy) proxyFile = createStream({
                        service: "instagram",
                        type: "proxy",
                        url,
                        filename: `instagram_${id}_${i + 1}.${itemExt}`
                    });

                    return {
                        type,
                        url: proxyFile || url,
                        /* thumbnails have `Cross-Origin-Resource-Policy`
                        ** set to `same-origin`, so we need to proxy them */
                        thumb: createStream({
                            service: "instagram",
                            type: "proxy",
                            url: displayUrl,
                            filename: `instagram_${id}_${i + 1}.jpg`
                        })
                    }
                });

            if (picker.length) return { picker }
        }

        if (shortcodeMedia?.video_url) {
            return {
                urls: shortcodeMedia.video_url,
                filename: `instagram_${id}.mp4`,
                audioFilename: `instagram_${id}_audio`
            }
        }

        const bestDisplayUrl = pickLargestDisplayUrl(shortcodeMedia);
        if (bestDisplayUrl) {
            return {
                urls: bestDisplayUrl,
                isPhoto: true,
                filename: `instagram_${id}.jpg`,
            }
        }
    }

    function extractNewPost(data, id, alwaysProxy) {
        const carousel = data.carousel_media;
        if (carousel) {
            const picker = carousel.filter(e => pickLargestCandidate(e?.image_versions2?.candidates)?.url)
                .map((e, i) => {
                    const type = e.video_versions?.length ? "video" : "photo";
                    const imageUrl = pickLargestCandidate(e.image_versions2.candidates).url;

                    let url = imageUrl;
                    let itemExt = type === "video" ? "mp4" : "jpg";

                    if (type === "video") {
                        const video = pickLargestCandidate(e.video_versions);
                        url = video.url;
                    }

                    let proxyFile;
                    if (alwaysProxy) proxyFile = createStream({
                        service: "instagram",
                        type: "proxy",
                        url,
                        filename: `instagram_${id}_${i + 1}.${itemExt}`
                    });

                    return {
                        type,
                        url: proxyFile || url,
                        /* thumbnails have `Cross-Origin-Resource-Policy`
                        ** set to `same-origin`, so we need to always proxy them */
                        thumb: createStream({
                            service: "instagram",
                            type: "proxy",
                            url: imageUrl,
                            filename: `instagram_${id}_${i + 1}.jpg`
                        })
                    }
                });

            if (picker.length) return { picker }
        } else if (data.video_versions?.length) {
            const video = pickLargestCandidate(data.video_versions);
            return {
                urls: video.url,
                filename: `instagram_${id}.mp4`,
                audioFilename: `instagram_${id}_audio`
            }
        } else if (data.image_versions2?.candidates?.length) {
            return {
                urls: pickLargestCandidate(data.image_versions2.candidates).url,
                isPhoto: true,
                filename: `instagram_${id}.jpg`,
            }
        }
    }

    async function getPost(id, alwaysProxy) {
        const hasData = data => data && (
            !Object.hasOwn(data, "gql_data") ||
            Boolean(data.gql_data?.shortcode_media || data.gql_data?.xdt_shortcode_media)
        );
        let data, result;
        try {
            const cookie = getCookie('instagram');

            const bearer = getCookie('instagram_bearer');
            const token = bearer?.values()?.token;

            // get media_id for mobile api, three methods
            const publicMediaId = await getMediaId(id);
            let media_id = publicMediaId;
            if (!media_id && token) media_id = await getMediaId(id, { token });
            if (!media_id && cookie) media_id = await getMediaId(id, { cookie });

            // mobile api (bearer)
            if (media_id && token) data = await requestMobileApi(media_id, { token });

            // mobile api (no cookie, cookie)
            if (media_id && !hasData(data)) data = await requestMobileApi(media_id);
            if (media_id && cookie && !hasData(data)) data = await requestMobileApi(media_id, { cookie });

            // web api (cookie), in case the mobile api rejects the cookie session
            if (publicMediaId && cookie && !hasData(data)) {
                const post = await requestWebPost(publicMediaId, cookie, id, alwaysProxy);
                if (post) return post;
            }

            // the remaining methods throw on unexpected pages,
            // which must not prevent the next one from being tried
            const ignoreError = () => {};

            // html embed (no cookie, cookie)
            if (!hasData(data)) data = await requestHTML(id).catch(ignoreError);
            if (!hasData(data) && cookie) data = await requestHTML(id, cookie).catch(ignoreError);

            // web app graphql api (no cookie, cookie)
            if (!hasData(data)) data = await requestGQL(id).catch(ignoreError);
            if (!hasData(data) && cookie) data = await requestGQL(id, cookie).catch(ignoreError);
        } catch {}

        if (!hasData(data)) {
            return getErrorContext(id);
        }

        if (data?.gql_data) {
            result = extractOldPost(data, id, alwaysProxy)
        } else {
            result = extractNewPost(data, id, alwaysProxy)
        }

        if (result) return result;
        return { error: "fetch.empty" }
    }

    async function usernameToId(username, cookie) {
        const url = new URL('https://www.instagram.com/api/v1/users/web_profile_info/');
        url.searchParams.set('username', username);

        try {
            const data = await request(url, cookie);
            if (data?.data?.user?.id) return data.data.user.id;
        } catch {}

        // Fallback for business/creator accounts where web_profile_info returns 400
        try {
            const html = await fetch(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
                headers: {
                    ...embedHeaders,
                    cookie
                },
                dispatcher
            }).then(r => r.text());

            const match = html.match(/"profile_id":"(\d+)"/)
                || html.match(/profilePage_(\d+)/)
                || html.match(/"target_id":"(\d+)"/);
            if (match?.[1]) return match[1];
        } catch {}
    }

    async function fetchReelsMedia(reelId, cookie) {
        const dtsgId = await findDtsgId(cookie);

        const url = new URL('https://www.instagram.com/api/graphql/');
        const requestData = {
            fb_dtsg: dtsgId,
            jazoest: '26438',
            variables: JSON.stringify({
                reel_ids_arr: [ reelId ],
            }),
            server_timestamps: true,
            doc_id: '25317500907894419'
        };

        try {
            const data = await request(url, cookie, 'POST', requestData);
            return data?.data?.xdt_api__v1__feed__reels_media?.reels_media?.find(m => m.id === reelId);
        } catch {}
    }

    async function getStory(username, id) {
        const cookie = getCookie('instagram');
        if (!cookie) return { error: "link.unsupported" };

        const userId = await usernameToId(username, cookie);
        if (!userId) return { error: "fetch.empty" };

        const media = await fetchReelsMedia(userId, cookie);
        const item = media?.items?.find(m => m.pk === id);
        if (!item) return { error: "fetch.empty" };

        if (item.video_versions?.length) {
            const video = pickLargestCandidate(item.video_versions);
            return {
                urls: video.url,
                filename: `instagram_${id}.mp4`,
                audioFilename: `instagram_${id}_audio`
            }
        }

        if (item.image_versions2?.candidates?.length) {
            return {
                urls: pickLargestCandidate(item.image_versions2.candidates).url,
                isPhoto: true,
                filename: `instagram_${id}.jpg`,
            }
        }

        return { error: "link.unsupported" };
    }

    async function getHighlight(highlightId, alwaysProxy) {
        const cookie = getCookie('instagram');
        if (!cookie) return { error: "link.unsupported" };

        const media = await fetchReelsMedia(`highlight:${highlightId}`, cookie);
        const items = media?.items;
        if (!Array.isArray(items) || !items.length) return { error: "fetch.empty" };

        if (items.length === 1) {
            const item = items[0];
            if (item.video_versions?.length) {
                const video = pickLargestCandidate(item.video_versions);
                return {
                    urls: video.url,
                    filename: `instagram_highlight_${highlightId}.mp4`,
                    audioFilename: `instagram_highlight_${highlightId}_audio`,
                };
            }
            const img = pickLargestCandidate(item.image_versions2?.candidates);
            if (img?.url) {
                return {
                    urls: img.url,
                    isPhoto: true,
                    filename: `instagram_highlight_${highlightId}.jpg`,
                };
            }
        }

        const picker = items
            .map((item, i) => {
                const isVideo = Boolean(item.video_versions?.length);
                const imageUrl = pickLargestCandidate(item.image_versions2?.candidates)?.url;
                const url = isVideo
                    ? pickLargestCandidate(item.video_versions)?.url
                    : imageUrl;
                if (!url) return null;

                const type = isVideo ? "video" : "photo";
                const itemExt = isVideo ? "mp4" : "jpg";
                const proxiedUrl = alwaysProxy ? createStream({
                    service: "instagram",
                    type: "proxy",
                    url,
                    filename: `instagram_highlight_${highlightId}_${i + 1}.${itemExt}`,
                }) : url;

                return {
                    type,
                    url: proxiedUrl,
                    ...(imageUrl ? {
                        thumb: createStream({
                            service: "instagram",
                            type: "proxy",
                            url: imageUrl,
                            filename: `instagram_highlight_${highlightId}_${i + 1}.jpg`,
                        })
                    } : {}),
                };
            })
            .filter(Boolean);

        if (picker.length) return { picker };
        return { error: "fetch.empty" };
    }

    async function requestMobileUserInfo(userId, { cookie, token } = {}) {
        const info = await fetch(`https://i.instagram.com/api/v1/users/${userId}/info/`, {
            headers: {
                ...mobileHeaders,
                ...(token && { authorization: `Bearer ${token}` }),
                ...(cookie && { cookie }),
            },
            dispatcher,
        }).then(r => r.json()).catch(() => {});

        return info?.user;
    }

    // what the website itself uses to show a profile, only works with a login
    async function requestProfileQuery(userId, cookie) {
        const dtsgId = await findDtsgId(cookie);
        if (!dtsgId) return;

        const url = new URL('https://www.instagram.com/graphql/query');
        const requestData = {
            fb_dtsg: dtsgId,
            variables: JSON.stringify({
                id: userId,
                enable_integrity_filters: true,
                // the query fails if any of these is missing
                ...Object.fromEntries([
                    'CannesGuardianExperience', 'CASB976Profile', 'ProfileInformTreatmentBanner', 'WebSchools',
                    'ProfileRingsGradient', 'LegalReport', 'RepostsConsumption', 'ShortDrama',
                ].map(name => [`__relay_internal__pv__Polaris${name}Enabledrelayprovider`, false])),
            }),
            server_timestamps: true,
            doc_id: '29442174885450179'
        };

        try {
            // without the name, instagram redirects to the home page
            const data = await request(url, cookie, 'POST', requestData, {
                'x-fb-friendly-name': 'PolarisProfilePageContentQuery'
            });
            return data?.data?.user;
        } catch {}
    }

    async function requestWebUserInfo(userId, cookie) {
        try {
            const info = await request(`https://www.instagram.com/api/v1/users/${userId}/info/`, cookie);
            return info?.user;
        } catch {}
    }

    async function fetchWebProfileInfo(username, cookie) {
        const url = new URL('https://www.instagram.com/api/v1/users/web_profile_info/');
        url.searchParams.set('username', username);

        try {
            if (cookie) {
                const data = await request(url, cookie);
                return data?.data?.user;
            }
            const res = await fetch(url, {
                headers: commonHeaders,
                dispatcher,
            });
            if (!res.ok) return;
            const data = await res.json();
            return data?.data?.user;
        } catch {}
    }

    async function fetchProfileHTML(username, cookie) {
        try {
            const html = await fetch(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
                headers: {
                    ...embedHeaders,
                    ...(cookie && { cookie }),
                },
                dispatcher,
            }).then(r => r.text());

            const xigUser = extractJsonObjectAfterKey(html, "xig_user_by_username");
            const matchedXigUser = xigUser && (
                !xigUser.username || xigUser.username.toLowerCase() === username.toLowerCase()
            ) ? xigUser : undefined;

            const userId = matchedXigUser?.pk || matchedXigUser?.id
                || html.match(/"profile_id":"(\d+)"/)?.[1]
                || html.match(/profilePage_(\d+)/)?.[1]
                || html.match(/"target_id":"(\d+)"/)?.[1];

            const ogImage = extractOgImage(html);
            const pic = extractProfilePic(matchedXigUser)
                || (ogImage ? { url: ogImage, quality: 1 } : undefined);

            return { userId, pic };
        } catch {}
    }

    async function getProfilePicture(username) {
        if (!isValidProfileUsername(username)) {
            return { error: "link.unsupported" };
        }

        const cookie = getCookie('instagram');
        const bearer = getCookie('instagram_bearer');
        const token = bearer?.values()?.token;

        let userId;
        let best;
        const consider = (candidate) => {
            if (candidate?.url && (!best || candidate.quality > best.quality)) {
                best = candidate;
            }
        };

        const webUser = await fetchWebProfileInfo(username, cookie);
        if (webUser) {
            userId = webUser.id || webUser.pk;
            consider(extractProfilePic(webUser));
        }

        if (!userId || !best) {
            const htmlProfile = await fetchProfileHTML(username, cookie);
            if (htmlProfile) {
                userId ||= htmlProfile.userId;
                consider(htmlProfile.pic);
            }
            if (cookie && !userId && !best) {
                const anonHtmlProfile = await fetchProfileHTML(username);
                if (anonHtmlProfile) {
                    userId ||= anonHtmlProfile.userId;
                    consider(anonHtmlProfile.pic);
                }
            }
        }

        if (userId && (!best || best.quality < 3)) {
            if (token) {
                consider(extractProfilePic(await requestMobileUserInfo(userId, { token })));
            }
            if ((!best || best.quality < 3) && cookie) {
                consider(extractProfilePic(await requestProfileQuery(userId, cookie)));
            }
            if ((!best || best.quality < 3) && cookie) {
                consider(extractProfilePic(await requestWebUserInfo(userId, cookie)));
            }
            if ((!best || best.quality < 3) && cookie) {
                consider(extractProfilePic(await requestMobileUserInfo(userId, { cookie })));
            }
            if (!best || best.quality < 3) {
                consider(extractProfilePic(await requestMobileUserInfo(userId)));
            }
        }

        if (best?.url) {
            return {
                urls: best.url,
                isPhoto: true,
                filename: `instagram_${username}_profile.jpg`,
            };
        }

        return { error: "fetch.empty" };
    }

    const { postId, shareId, storyId, highlightId, username, profileUsername, alwaysProxy } = obj;

    if (shareId) {
        return resolveRedirectingURL(
            `https://www.instagram.com/share/${shareId}/`,
            dispatcher,
            // for some reason instagram decides to return HTML
            // instead of a redirect when requesting with a normal
            // browser user-agent
            {'User-Agent': 'curl/7.88.1'}
        ).then(match => instagram({
            ...obj, ...match,
            shareId: undefined
        }));
    }

    if (postId) return getPost(postId, alwaysProxy);
    if (highlightId) return getHighlight(highlightId, alwaysProxy);
    if (username && storyId) return getStory(username, storyId);
    if (profileUsername) return getProfilePicture(profileUsername);

    return { error: "fetch.empty" }
}
