import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import { isCluster } from "../config.js";
import { getCompletion } from "./event-log.js";
import { isPrimary, isWorker, mainOnMessage } from "./cluster.js";

// Anonymous counters per UTC day: names of services, error codes and numbers
// only. A request belongs to the day on which it ended.

const VERSION = 1;
const DAYS_KEPT = 90;
const SAVE_DELAY = 30 * 1000;
// docker kills a container 10 seconds after asking it to stop
const SHUTDOWN_GRACE = 8 * 1000;

const COUNTERS = [
    'rateLimited', 'cancelledDownloads', 'ffmpegFailures', 'requestMs', 'downloadMs'
];

const dayOf = (time) => new Date(time).toISOString().slice(0, 10);
const toCount = (value) => Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
const toKey = (value) => /^[a-z][\w.-]{0,63}$/i.test(value) ? value : 'other';

// plain objects would already have keys such as "constructor"
const add = (object, key, amount = 1) => {
    object[key] = toCount(object[key]) + toCount(amount);
}
const group = (object, key) => object[key] ??= Object.create(null);

const newDay = (time) => {
    const day = { since: new Date(time).toISOString(), final: false };
    COUNTERS.forEach(key => day[key] = 0);
    day.requests = Object.create(null);
    day.downloads = Object.create(null);
    day.errors = Object.create(null);
    return day;
}

// Rebuilds a stored day, so that nothing but counters can come out of a file.
const restoreDay = (stored) => {
    const day = newDay(Date.parse(stored.since));
    day.final = stored.final === true;
    COUNTERS.forEach(key => day[key] = toCount(stored[key]));

    for (const kind of ['requests', 'downloads']) {
        for (const [ service, outcomes ] of Object.entries(stored[kind] ?? {})) {
            for (const outcome of ['ok', 'error', 'cancelled']) {
                if (outcomes?.[outcome]) add(group(day[kind], toKey(service)), outcome, outcomes[outcome]);
            }
        }
    }
    for (const [ code, count ] of Object.entries(stored.errors ?? {})) {
        add(day.errors, toKey(code), count);
    }
    return day;
}

const warn = (action, error) => {
    const reason = String(error?.code ?? error?.name).replace(/\W/g, '_');
    console.error(`[totals] could not ${action} the daily totals file (${reason})`);
}

export class DailyTotals {
    days = {};
    active = 0;
    #file; #now; #saveTimer; #lastWarning;

    constructor({ file, now = Date.now } = {}) {
        this.#now = now;
        this.#file = file;
        if (file) this.#load();
        this.today();
    }

    #load() {
        try {
            const content = readFileSync(this.#file, 'utf8');
            if (!content.trim()) return;

            const stored = JSON.parse(content);
            if (stored?.version !== VERSION || !stored.days) throw new TypeError();

            const today = dayOf(this.#now());
            for (const [ date, day ] of Object.entries(stored.days)) {
                // a date in the future can only come from a wrong clock
                if (/^\d{4}-\d\d-\d\d$/.test(date) && date <= today) {
                    this.days[date] = restoreDay(day);
                }
            }
        } catch (error) {
            if (error?.code === 'ENOENT') return;
            // it may be some other file, or worth repairing: don't replace it
            warn('read', error);
            console.error('[totals] saving is off until that file is fixed or removed');
            this.days = {};
            this.#file = undefined;
        }
    }

    save() {
        clearTimeout(this.#saveTimer);
        this.#saveTimer = undefined;
        if (!this.#file) return;

        const temporary = `${this.#file}.tmp`;
        try {
            writeFileSync(temporary, JSON.stringify({ version: VERSION, days: this.days }) + '\n');
            renameSync(temporary, this.#file);
            this.#lastWarning = undefined;
        } catch (error) {
            try { rmSync(temporary, { force: true }) } catch {}
            if (this.#lastWarning !== error.code) warn('save', error);
            this.#lastWarning = error.code;
        }
    }

    #saveSoon() {
        if (this.#file) this.#saveTimer ??= setTimeout(() => this.save(), SAVE_DELAY).unref();
    }

    // Prints one day. Lines with the same day and "since" repeat each other,
    // so only the last of them counts.
    log(date = dayOf(this.#now())) {
        const day = this.days[date];
        if (day) console.log(`[totals] ${new Date(this.#now()).toISOString()} ${JSON.stringify({ day: date, ...day })}`);
    }

    // Returns the counters of the current day, after closing older days.
    today() {
        const date = dayOf(this.#now());
        const newest = Object.keys(this.days).sort().at(-1);

        // the clock can also step back a little around midnight
        if (newest >= date) return this.days[newest];

        for (const [ old, day ] of Object.entries(this.days)) {
            if (day.final) continue;
            day.final = true;
            this.log(old);
        }

        this.days[date] = newDay(this.#now());
        for (const old of Object.keys(this.days).sort().slice(0, -DAYS_KEPT)) {
            delete this.days[old];
        }
        this.#saveSoon();
        return this.days[date];
    }

    apply({ type, kind, service, outcome, code, status, ms }) {
        if (type === 'begin') return this.active++;
        if (type === 'end') this.active = Math.max(0, this.active - 1);

        const day = this.today();
        if (type === 'ffmpeg') {
            add(day, 'ffmpegFailures');
        } else {
            if (kind) {
                add(group(day[kind], toKey(service ?? 'none')), outcome);
                add(day, kind === 'downloads' ? 'downloadMs' : 'requestMs', ms);
                if (kind === 'downloads' && outcome === 'cancelled') add(day, 'cancelledDownloads');
            }
            if (status === 429) add(day, 'rateLimited');
            if (code) add(day.errors, toKey(code));
        }
        this.#saveSoon();
    }
}

let totals, started = false;

// Never throws. Other processes of a cluster pass their counts to the primary.
const record = (event) => {
    if (!started) return;
    try {
        if (isWorker) process.send({ dailyTotals: event });
        else totals.apply(event);
    } catch {}
}

export const countFFmpegFailure = () => record({ type: 'ffmpeg' });

export const countRequests = (req, res, next) => {
    const startedAt = Date.now();
    record({ type: 'begin' });

    res.on('close', () => {
        const completion = getCompletion(res);
        const status = completion === 'cancelled' ? undefined : res.statusCode;
        const isDownload = req.method === 'GET' && req.path === '/tunnel';

        let outcome = 'ok', code;
        if (completion === 'cancelled') {
            outcome = 'cancelled';
        } else if (completion === 'failed') {
            outcome = 'error';
            code = req._logError ?? 'error.tunnel.interrupted';
        } else if (status >= 400) {
            outcome = 'error';
            code = req._logError ?? `http.${status}`;
        }

        let kind;
        if (isDownload && !req.query.p) kind = 'downloads';
        else if (req.method === 'POST' && req.path === '/') kind = 'requests';

        record({
            type: 'end', kind, outcome, status, ms: Date.now() - startedAt,
            service: req._logService,
            // anything else that fails is mostly bots, except for new sessions
            code: kind || req.path === '/session' ? code : undefined,
        });
    });
    next();
}

const watchMidnight = () => {
    const now = Date.now();
    const midnight = new Date(now).setUTCHours(24, 0, 0, 0);
    setTimeout(() => {
        try { totals.today(); totals.save(); } catch {}
        watchMidnight();
    }, midnight - now + 1).unref();
}

const stopOn = (signal, exitCode) => {
    let stopping = false;
    process.on(signal, () => {
        const finish = () => {
            try {
                totals.today();
                totals.log();
                totals.save();
            } catch {}
            process.exit(exitCode);
        };
        if (stopping) return finish();
        stopping = true;

        // having a handler disables the default exit, so let running
        // downloads end and leave as soon as nothing is left
        const deadline = Date.now() + SHUTDOWN_GRACE;
        const check = () => totals.active && Date.now() < deadline
            ? setTimeout(check, 50)
            : finish();
        check();
    });
}

export const startDailyTotals = (file) => {
    if (started) return;
    started = true;
    if (isWorker) return;

    totals = new DailyTotals({ file });
    if (isCluster && isPrimary) {
        mainOnMessage(message => message?.dailyTotals && record(message.dailyTotals));
    }
    watchMidnight();
    stopOn('SIGTERM', 143);
    stopOn('SIGINT', 130);
}
