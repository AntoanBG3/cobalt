import { env } from "../config.js";
import { describeError, logEvent } from "../misc/event-log.js";

// true or false is Cloudflare's verdict, undefined means there was none
export const verifyTurnstileToken = async (turnstileResponse, ip, requestId) => {
    let status;
    const result = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            secret: env.turnstileSecret,
            response: turnstileResponse,
            remoteip: ip,
        }),
    })
    .then(r => {
        status = r.status;
        return r.json();
    })
    .catch(error => ({ error }));

    const log = (fields) => logEvent('auth', { req: requestId, stage: 'turnstile', status, ...fields });

    if (typeof result?.success !== 'boolean') {
        const known = [turnstileResponse, ip, env.turnstileSecret];
        log({ reason: 'unreachable', ...(result?.error && describeError(result.error, known)) });
        return;
    }

    if (!result.success) {
        log({ reason: 'rejected', codes: [result['error-codes']].flat().join('.') });
    }

    return result.success;
}
