import cors from "cors";
import http from "node:http";
import { rateLimit } from "express-rate-limit";
import { setGlobalDispatcher, EnvHttpProxyAgent } from "undici";
import { getCommit, getBranch, getRemote, getVersion } from "@imput/version-info";

import jwt from "../security/jwt.js";
import stream from "../stream/stream.js";
import match from "../processing/match.js";

import { env } from "../config.js";
import { extract } from "../processing/url.js";
import { Bright, Cyan } from "../misc/console-text.js";
import { hashHmac } from "../security/secrets.js";
import { createRequestId, describeError, getCompletion, logEvent } from "../misc/event-log.js";
import { countRequests, startDailyTotals } from "../misc/daily-totals.js";
import { createStore } from "../store/redis-ratelimit.js";
import { randomizeCiphers } from "../misc/randomize-ciphers.js";
import { verifyTurnstileToken } from "../security/turnstile.js";
import { friendlyServiceName } from "../processing/service-alias.js";
import { verifyStream, destroyInternalStream } from "../stream/manage.js";
import { createResponse, normalizeRequest, getIP } from "../processing/request.js";
import { setupTunnelHandler } from "./itunnel.js";

import * as APIKeys from "../security/api-keys.js";
import * as Cookies from "../processing/cookie/manager.js";
import * as YouTubeSession from "../processing/helpers/youtube-session.js";

const git = {
    branch: await getBranch(),
    commit: await getCommit(),
    remote: await getRemote(),
}

const version = await getVersion();

const acceptRegex = /^application\/json(; charset=utf-8)?$/;

const corsConfig = env.corsWildcard ? {} : {
    origin: env.corsURL,
    optionsSuccessStatus: 200
}

const fail = (res, code, context) => {
    if (res.req) res.req._logError = code;
    const { status, body } = createResponse("error", { code, context });
    res.status(status).json(body);
}

// any other path can be a link that someone pasted after the API's address
const loggedPaths = new Set(['/', '/tunnel', '/session', '/favicon.ico']);

const transcodeTypes = new Set(['merge', 'remux', 'mute', 'audio', 'gif']);

export const runAPI = async (express, app, __dirname, isPrimary = true) => {
    const startTime = new Date();
    const startTimestamp = startTime.getTime();

    const getServerInfo = () => {
        return JSON.stringify({
            cobalt: {
                version: version,
                url: env.apiURL,
                startTime: `${startTimestamp}`,
                turnstileSitekey: env.sessionEnabled ? env.turnstileSitekey : undefined,
                services: [...env.enabledServices].map(e => {
                    return friendlyServiceName(e);
                }),
            },
            git,
        });
    }

    const serverInfo = getServerInfo();

    const handleRateExceeded = (req, res) => {
        req._logError = "error.api.rate_exceeded";
        const { body } = createResponse("error", {
            code: "error.api.rate_exceeded",
            context: {
                limit: env.rateLimitWindow
            }
        });
        return res.status(429).json(body);
    };

    const keyGenerator = (req) => hashHmac(getIP(req), 'rate').toString('base64url');

    const sessionLimiter = rateLimit({
        windowMs: env.sessionRateLimitWindow * 1000,
        limit: env.sessionRateLimit,
        standardHeaders: 'draft-6',
        legacyHeaders: false,
        keyGenerator,
        store: await createStore('session'),
        handler: handleRateExceeded
    });

    const apiLimiter = rateLimit({
        windowMs: env.rateLimitWindow * 1000,
        limit: (req) => req.rateLimitMax || env.rateLimitMax,
        standardHeaders: 'draft-6',
        legacyHeaders: false,
        keyGenerator: req => req.rateLimitKey || keyGenerator(req),
        store: await createStore('api'),
        handler: handleRateExceeded
    });

    const globalApiLimiter = rateLimit({
        windowMs: env.globalRateLimitWindow * 1000,
        limit: () => env.globalRateLimitMax,
        standardHeaders: false,
        legacyHeaders: false,
        skip: (req) => !env.globalRateLimitMax || req.authType === "key",
        keyGenerator: () => "global",
        store: await createStore('global_api'),
        handler: (req, res) => {
            req._logError = "error.api.rate_exceeded.global";
            const { body } = createResponse("error", {
                code: "error.api.rate_exceeded",
                context: {
                    limit: env.globalRateLimitWindow
                }
            });
            return res.status(429).json(body);
        }
    });

    const apiTunnelLimiter = rateLimit({
        windowMs: env.tunnelRateLimitWindow * 1000,
        limit: env.tunnelRateLimitMax,
        standardHeaders: 'draft-6',
        legacyHeaders: false,
        keyGenerator: req => keyGenerator(req),
        store: await createStore('tunnel'),
        handler: (req, res) => {
            req._logError = "error.api.rate_exceeded";
            return res.sendStatus(429);
        }
    });

    const globalTunnelLimiter = rateLimit({
        windowMs: env.globalTunnelRateLimitWindow * 1000,
        limit: () => env.globalTunnelRateLimitMax,
        standardHeaders: false,
        legacyHeaders: false,
        skip: () => !env.globalTunnelRateLimitMax,
        keyGenerator: () => "global",
        store: await createStore('global_tunnel'),
        handler: (req, res) => {
            req._logError = "error.api.rate_exceeded.global";
            return res.sendStatus(429);
        }
    });

    let activeTranscodes = 0;

    app.set('trust proxy', ['loopback', 'uniquelocal']);
    // the default parser turns ?id[toString]=x into an object
    // that throws when it's converted to a string
    app.set('query parser', 'simple');

    if (env.accessLog) {
        app.use((req, res, next) => {
            const startedAt = Date.now();
            req._logId = createRequestId();

            // read now: the address is gone once the client has disconnected
            let ip = 'unknown';
            let ipTag = 'unknown';
            try {
                ip = getIP(req);
                ipTag = hashHmac(ip, 'rate').toString('base64url').slice(0, 8);
            } catch {}

            // "close" comes exactly once, after "finish" or instead of it
            res.on('close', () => {
                if (req.method === 'GET' && req.path === '/' && (ip === '127.0.0.1' || ip === '::1')) {
                    return;
                }
                const parts = [
                    '[access]',
                    new Date().toISOString(),
                    req.method,
                    loggedPaths.has(req.path) ? req.path : '/*',
                    res.statusCode,
                    `${Date.now() - startedAt}ms`,
                    `ip=${ipTag}`,
                    `auth=${req.authType || 'none'}`,
                ];
                if (req._logService) parts.push(`svc=${req._logService}`);
                if (req._logError) parts.push(`err=${req._logError}`);
                parts.push(`done=${getCompletion(res)}`, `req=${req._logId}`);
                console.log(parts.join(' '));
            });
            next();
        });
    }

    if (env.dailyTotals) {
        startDailyTotals(env.dailyTotalsFile);
        app.use(countRequests);
    }

    app.use('/', cors({
        methods: ['GET', 'POST'],
        exposedHeaders: [
            'Ratelimit-Limit',
            'Ratelimit-Policy',
            'Ratelimit-Remaining',
            'Ratelimit-Reset'
        ],
        ...corsConfig,
    }));

    app.post('/', (req, res, next) => {
        if (!acceptRegex.test(req.header('Accept'))) {
            return fail(res, "error.api.header.accept");
        }
        if (!acceptRegex.test(req.header('Content-Type'))) {
            return fail(res, "error.api.header.content_type");
        }
        next();
    });

    app.post('/', (req, res, next) => {
        if (!env.apiKeyURL) {
            return next();
        }

        const { success, error } = APIKeys.validateAuthorization(req);
        if (!success) {
            // We call next() here if either if:
            // a) we have user sessions enabled, meaning the request
            //    will still need a Bearer token to not be rejected, or
            // b) we do not require the user to be authenticated, and
            //    so they can just make the request with the regular
            //    rate limit configuration;
            // otherwise, we reject the request.
            if (
                (env.sessionEnabled || !env.authRequired)
                && ['missing', 'not_api_key'].includes(error)
            ) {
                return next();
            }

            return fail(res, `error.api.auth.key.${error}`);
        }

        req.authType = "key";
        return next();
    });

    app.post('/', (req, res, next) => {
        if (!env.sessionEnabled || req.rateLimitKey) {
            return next();
        }

        try {
            const authorization = req.header("Authorization");
            if (!authorization) {
                return fail(res, "error.api.auth.jwt.missing");
            }

            if (authorization.length >= 256) {
                return fail(res, "error.api.auth.jwt.invalid");
            }

            const [ type, token, ...rest ] = authorization.split(" ");
            if (!token || type.toLowerCase() !== 'bearer' || rest.length) {
                return fail(res, "error.api.auth.jwt.invalid");
            }

            if (!jwt.verify(token, getIP(req, 32))) {
                return fail(res, "error.api.auth.jwt.invalid");
            }

            // Leave req.rateLimitKey unset so apiLimiter keys by stringified
            // IP hash instead of a raw Buffer or per-JWT token.
            req.authType = "session";
        } catch (error) {
            logEvent('auth', { req: req._logId, stage: 'session-check', ...describeError(error, [req.ip]) });
            return fail(res, "error.api.generic");
        }
        next();
    });

    app.post('/', apiLimiter, globalApiLimiter);
    app.use('/', express.json({ limit: 1024 }));

    app.use('/', (err, _, res, next) => {
        if (err) {
            const { status, body } = createResponse("error", {
                code: "error.api.invalid_body",
            });
            return res.status(status).json(body);
        }

        next();
    });

    app.post("/session", sessionLimiter, async (req, res) => {
        if (!env.sessionEnabled) {
            return fail(res, "error.api.auth.not_configured")
        }

        const turnstileResponse = req.header("cf-turnstile-response");

        if (!turnstileResponse) {
            return fail(res, "error.api.auth.turnstile.missing");
        }

        const turnstileResult = await verifyTurnstileToken(
            turnstileResponse,
            req.ip,
            req._logId
        );

        if (!turnstileResult) {
            fail(res, "error.api.auth.turnstile.invalid");
            // the client gets the same answer either way, only the log differs
            if (turnstileResult === undefined) {
                req._logError = "error.api.auth.turnstile.unreachable";
            }
            return;
        }

        try {
            res.json(jwt.generate(getIP(req, 32)));
        } catch (error) {
            logEvent('auth', { req: req._logId, stage: 'session-create', ...describeError(error, [req.ip]) });
            return fail(res, "error.api.generic");
        }
    });

    app.post('/', async (req, res) => {
        const request = req.body;

        if (!request.url) {
            return fail(res, "error.api.link.missing");
        }

        const { success, data: normalizedRequest } = await normalizeRequest(request);
        if (!success) {
            return fail(res, "error.api.invalid_body");
        }

        const parsed = extract(
            normalizedRequest.url,
            APIKeys.getAllowedServices(req.rateLimitKey),
        );

        if (!parsed) {
            return fail(res, "error.api.link.invalid");
        }

        if ("error" in parsed) {
            let context;
            if (parsed?.context) {
                context = parsed.context;
            }
            return fail(res, `error.api.${parsed.error}`, context);
        }

        req._logService = parsed.host;

        try {
            const result = await match({
                host: parsed.host,
                patternMatch: parsed.patternMatch,
                params: normalizedRequest,
                authType: req.authType ?? "none",
                requestId: req._logId,
            });

            if (result.body?.status === "error") {
                req._logError = result.body?.error?.code;
            }
            res.status(result.status).json(result.body);
        } catch (error) {
            logEvent('service', {
                req: req._logId, svc: parsed.host, stage: 'respond',
                ...describeError(error, [normalizedRequest.url, parsed.patternMatch]),
            });
            fail(res, "error.api.generic");
        }
    });

    app.use('/tunnel', cors({
        methods: ['GET'],
        exposedHeaders: [
            'Estimated-Content-Length',
            'Content-Disposition'
        ],
        ...corsConfig,
    }));

    app.get('/tunnel', apiTunnelLimiter, globalTunnelLimiter, async (req, res) => {
        const id = String(req.query.id);
        const exp = String(req.query.exp);
        const sig = String(req.query.sig);
        const sec = String(req.query.sec);
        const iv = String(req.query.iv);

        const checkQueries = id && exp && sig && sec && iv;
        const checkBaseLength = id.length === 21 && exp.length === 13;
        const checkSafeLength = sig.length === 43 && sec.length === 43 && iv.length === 22;

        if (!checkQueries || !checkBaseLength || !checkSafeLength) {
            req._logError = "error.api.tunnel.invalid_query";
            return res.status(400).end();
        }

        if (req.query.p) {
            return res.status(200).end();
        }

        const streamInfo = await verifyStream(id, sig, exp, sec, iv);
        if (!streamInfo?.service) {
            req._logError = streamInfo?.status === 401
                ? "error.api.tunnel.invalid_signature"
                : streamInfo?.status === 404
                    ? "error.api.tunnel.expired"
                    : "error.api.tunnel.verify_failed";
            return res.status(streamInfo.status).end();
        }

        req._logService = streamInfo.service;

        const isTranscode = transcodeTypes.has(streamInfo.type);
        if (isTranscode && env.maxConcurrentTranscodes > 0) {
            if (activeTranscodes >= env.maxConcurrentTranscodes) {
                [streamInfo.urls].flat().forEach(destroyInternalStream);
                if (streamInfo.subtitles) destroyInternalStream(streamInfo.subtitles);
                req._logError = "error.api.capacity";
                return res.sendStatus(503);
            }

            activeTranscodes++;
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                activeTranscodes = Math.max(0, activeTranscodes - 1);
            };
            res.once('close', release);
            res.once('finish', release);
            if (res.destroyed || res.writableEnded) {
                release();
                [streamInfo.urls].flat().forEach(destroyInternalStream);
                if (streamInfo.subtitles) destroyInternalStream(streamInfo.subtitles);
                return;
            }
        }

        if (streamInfo.type === 'proxy') {
            streamInfo.range = req.headers['range'];
        }

        return stream(res, streamInfo);
    });

    app.get('/', (_, res) => {
        res.type('json');
        res.status(200).send(env.envFile ? getServerInfo() : serverInfo);
    })

    app.get('/favicon.ico', (req, res) => {
        res.status(404).end();
    })

    app.get('/*', (req, res) => {
        res.redirect('/');
    })

    // handle all express errors
    app.use((_, __, res, ___) => {
        return fail(res, "error.api.generic");
    })

    randomizeCiphers();
    setInterval(randomizeCiphers, 1000 * 60 * 30); // shuffle ciphers every 30 minutes

    env.subscribe(['externalProxy', 'httpProxyValues'], () => {
        // TODO: remove env.externalProxy in a future version
        const options = {};
        if (env.externalProxy) {
            options.httpProxy = env.externalProxy;
        }

        setGlobalDispatcher(
            new EnvHttpProxyAgent(options)
        );
    });

    http.createServer(app).listen({
        port: env.apiPort,
        host: env.listenAddress,
        reusePort: env.instanceCount > 1 || undefined
    }, () => {
        if (isPrimary) {
            console.log(`\n` +
                Bright(Cyan("cobalt ")) + Bright("API ^ω^") + "\n" +

                "~~~~~~\n" +
                Bright("version: ") + version + "\n" +
                Bright("commit: ") + git.commit + "\n" +
                Bright("branch: ") + git.branch + "\n" +
                Bright("remote: ") + git.remote + "\n" +
                Bright("start time: ") + startTime.toUTCString() + "\n" +
                "~~~~~~\n" +

                Bright("url: ") + Bright(Cyan(env.apiURL)) + "\n" +
                Bright("port: ") + env.apiPort + "\n"
            );
        }

        if (env.apiKeyURL) {
            APIKeys.setup(env.apiKeyURL);
        }

        if (env.cookiePath) {
            Cookies.setup(env.cookiePath);
        }

        if (env.ytSessionServer) {
            YouTubeSession.setup();
        }
    });

    setupTunnelHandler();
}
