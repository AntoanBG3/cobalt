import { isIPv6 } from "node:net";
import { randomBytes } from "node:crypto";

import { env } from "../config.js";

const MAX_MESSAGE = 200;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Every string worth hiding inside a value: URLs (and their hosts) and
// anything nested in arrays or plain objects, such as file metadata.
const collectStrings = (value, out = new Set(), depth = 0) => {
    if (value instanceof URL) {
        out.add(value.href).add(value.hostname);
    } else if (typeof value === 'string' || typeof value === 'number') {
        const text = String(value).trim();
        if (text) out.add(text);
        if (URL.canParse(text)) out.add(new URL(text).hostname);
    } else if (value && typeof value === 'object' && depth < 3) {
        Object.values(value).forEach(v => collectStrings(v, out, depth + 1));
    }
    return out;
}

// Error text can quote the page, the link or the file being processed.
// `known` holds values that must not survive whatever they look like (titles,
// filenames, IDs); everything else is recognised by shape.
export const cleanMessage = (text, known = []) => {
    let message = String(text ?? '');

    for (const value of [...collectStrings(known)].sort((a, b) => b.length - a.length)) {
        message = message.replace(
            new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(value)}(?![\\p{L}\\p{N}])`, 'giu'),
            '<hidden>'
        );
    }

    message = message
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[\d;]*m/g, '')
        .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
        .slice(0, 4000)
        .replace(/\((reading|setting) '([A-Za-z_$]{1,30})'\)/g, '($1 $2)')
        .replace(/\b(set-cookie|cookie|authorization)["']?\s*[:=].*/gi, '$1: <hidden>')
        .replace(/\b(bearer|api-key)\s+\S+/gi, '$1 <hidden>')
        .replace(/\b[a-z][a-z0-9+.-]*:(?:\\?\/){2}\S*/gi, '<url>')
        .replace(/\bhttps?%3A\S*/gi, '<url>')
        .replace(/(?<![\w/])(?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?\/\S*/gi, '<url>')
        .replace(/\b(getaddrinfo \w+) \S+/g, '$1 <host>')
        // JSON.parse and many libraries quote their input
        .replace(/"[^]*"/g, '<quoted>')
        .replace(/[“„«][^]*[”“»]/g, '<quoted>')
        .replace(/`[^]*`/g, '<quoted>')
        .replace(/(?<!\w)'[^]*'(?!\w)/g, '<quoted>')
        .replace(/[?&][\w.%[\]-]+=\S*/g, '<query>')
        .replace(/([\w-]+)=[^\s<]\S*/g, '$1=<hidden>')
        .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<ip>')
        .replace(/(?<![\w:])[\da-f]*(?::[\da-f]*){2,}(?:%\w+)?/gi,
            m => isIPv6(m) || m.includes('::') || m.split(':').length > 4 ? '<ip>' : m)
        // long words, or shorter ones with digits, are IDs and tokens
        .replace(/[\w-]{20,}|(?=[\w-]*\d)[\w-]{10,}/g, '<id>')
        .replace(/["\\]/g, '')
        .trim();

    return message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}...` : message;
}

export const describeError = (error, known) => {
    try {
        const isObject = error && typeof error === 'object';
        return {
            name: isObject ? error.name || 'Error' : typeof error,
            code: isObject ? error.code ?? error.cause?.code : undefined,
            msg: cleanMessage(isObject ? error.message : error, known),
        };
    } catch {
        return { name: 'unreadable' };
    }
}

// One `[tag] time key=value ...` line, next to the [access] lines and under
// the same ACCESS_LOG=1 switch. Logging must never break a request.
export const logEvent = (tag, { msg, ...fields }) => {
    if (!env.accessLog) return;
    try {
        const parts = [`[${tag}]`, new Date().toISOString()];
        for (const [ key, value ] of Object.entries(fields)) {
            if (value === undefined || value === null || value === '') continue;
            parts.push(`${key}=${String(value).replace(/[^\w.:-]/g, '_').slice(0, 64)}`);
        }
        if (msg) parts.push(`msg="${msg}"`);
        console.log(parts.join(' '));
    } catch {}
}

export const createRequestId = () => randomBytes(4).toString('hex');

// Call before the server itself cuts a response short, so that it can be told
// apart from a client that went away.
export const markFailed = (res) => {
    if (res.req && !res.destroyed) res.req._logFailed = true;
}

// How a closed response ended: "yes" if it was sent in full (whatever its
// status), "failed" if the server had to cut it short, or "cancelled".
export const getCompletion = (res) => {
    // first, as a destroyed response that is then ended also counts as finished
    if (res.req?._logFailed) return 'failed';
    return res.writableFinished ? 'yes' : 'cancelled';
}
