// ==UserScript==
// @name         ABB Magnet Library
// @namespace    https://github.com/Cheerfulmoss/abb-tools
// @version      2.1.0
// @description  Shared parsing, magnet building, fetching, caching and logging for AudioBook Bay userscripts. Not meant to run standalone: include it via @require.
// ==/UserScript==

/* exported ABBLib */
var ABBLib = (function () {
    'use strict';

    const VERSION = "2.1.0";

    /* ════════════════════════════ Settings ════════════════════════════ */

    const LEVELS = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

    const settings = {
        // What reaches the console: "debug", "info", "warn", "error" or "silent".
        // A library should be quiet unless asked, so it starts at "warn".
        logLevel: "warn",
        logTag: "ABB",
        fetchTimeoutMs: 15000,
        // Extra attempts after a network error, timeout, 429 or 5xx. Other HTTP errors fail at once.
        fetchRetries: 1,
        // Remember results for this tab session (sessionStorage).
        cacheResults: true,
        // One file holding at least this share of the audio makes the release "Single file".
        singleFileShare: 0.9,
    };

    /** Change settings. Unknown keys and unknown log levels are refused with a warning.
     *  Returns a copy of the settings in force. */
    function configure(overrides = {}) {
        for (const [k, v] of Object.entries(overrides)) {
            if (!(k in settings)) { log.warn(`configure: unknown setting "${k}"`); continue; }
            if (k === "logLevel" && !(v in LEVELS)) {
                log.warn(`configure: unknown logLevel "${v}" (use ${Object.keys(LEVELS).join(", ")})`);
                continue;
            }
            if (v !== undefined) settings[k] = v;
        }
        return { ...settings };
    }

    /* ════════════════════════════ Logging ════════════════════════════ */

    const BADGE = "background:#14243a;color:#f1cf82;border-radius:3px;padding:1px 6px;font-weight:bold";
    // debug uses console.log: browsers hide console.debug unless "Verbose" is ticked.
    const METHOD = { debug: "log", info: "info", warn: "warn", error: "error" };

    function emit(level, args) {
        if (LEVELS[level] < LEVELS[settings.logLevel]) return;
        const time = new Date().toLocaleTimeString();
        console[METHOD[level]](`%c☠ ${settings.logTag}%c ${time} ${level.toUpperCase()}`, BADGE, "", ...args);
    }

    /** log.debug / log.info / log.warn / log.error, filtered by settings.logLevel. */
    const log = Object.freeze({
        debug: (...a) => emit("debug", a),
        info: (...a) => emit("info", a),
        warn: (...a) => emit("warn", a),
        error: (...a) => emit("error", a),
    });

    /* ════════════════════════════ Helpers ════════════════════════════ */

    const clean = s => (s ?? "").replace(/\s+/g, " ").trim();
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    const HASH = /^[a-f0-9]{40}$/i;
    const TRACKER_URL = /^(udp|https?|wss?):\/\/\S+$/i;
    const AUDIO_EXT = /\.(mp3|mp4|m4a|m4b|aac|ogg|oga|opus|flac|wav|wma|mka|aax|aa|ape|alac)$/i;
    const ABB_HOST = /^(www\.)?audiobookbay\./i;

    /** A 40-character hex info hash in lowercase, or null for anything else. */
    function normalizeHash(raw) {
        const h = (raw || "").replace(/\s+/g, "");
        return HASH.test(h) ? h.toLowerCase() : null;
    }

    /* ════════════════════════════ Parsing ════════════════════════════ */

    /** A row label as a key: "Info Hash:" and "InfoHash" both become "info hash". */
    const labelOf = cell => clean(cell.textContent).replace(/:$/, "").toLowerCase().replace(/^info\s*hash$/, "info hash");

    /** The table holding "Info Hash:", "Tracker:" and the file list, or null. */
    function findInfoTable(doc) {
        for (const td of doc.querySelectorAll("td")) {
            if (labelOf(td) === "info hash") return td.closest("table");
        }
        return null;
    }

    /**
     * Read a torrent page's info table and title.
     * @returns {{infoHash: string|null, title: string|null, trackers: string[],
     *            fileRows: string[], errors: string[]}}
     *   fileRows is the text of every one-cell row (the file list plus the site's notes).
     */
    function parseTorrent(doc) {
        const errors = [];
        const trackers = [];
        const fileRows = [];
        let rawHash = null;

        const table = findInfoTable(doc);
        if (!table) errors.push('No torrent table found (looked for a cell reading "Info Hash:").');

        for (const row of table ? table.rows : []) {
            const cells = row.cells;
            if (cells.length === 1) { fileRows.push(clean(cells[0].textContent)); continue; }
            if (cells.length < 2) continue;
            const key = labelOf(cells[0]);
            const value = clean(cells[1].textContent);
            // "Announce URL" is the main tracker; "Tracker" rows repeat it and add backups.
            if (key === "tracker" || key === "announce url") {
                if (TRACKER_URL.test(value)) trackers.push(value);
                else if (value) errors.push(`Left out a tracker that is not a URL: "${value}"`);
            } else if (key === "info hash") {
                rawHash = value;
            }
        }

        const infoHash = normalizeHash(rawHash);
        if (table && !rawHash) errors.push("The Info Hash row is empty.");
        else if (table && !infoHash) errors.push(`The info hash "${rawHash}" is not 40 hex characters.`);

        const title = clean((doc.querySelector(".postTitle h1") || doc.querySelector("h1"))?.textContent) || null;
        if (!title) errors.push("No title found; the magnet will have no name.");

        return {
            infoHash,
            title,
            trackers: [...new Set(trackers)],
            fileRows,
            errors,
        };
    }

    /**
     * Build a magnet URI from parseTorrent's result.
     * @returns {string|null} null when the info hash is missing or invalid. A missing
     *   title only means no display name; no trackers means the client must use DHT.
     */
    function buildMagnet(parsed) {
        const { infoHash, title, trackers } = parsed || {};
        const hash = normalizeHash(infoHash);
        if (!hash) return null;
        let magnet = `magnet:?xt=urn:btih:${hash}`;
        if (title) magnet += `&dn=${encodeURIComponent(title)}`;
        for (const t of trackers || []) magnet += `&tr=${encodeURIComponent(t)}`;
        return magnet;
    }

    /**
     * Author, narrator, format, bitrate and abridged status from the description block.
     * Each is null when the page doesn't give it.
     */
    function parseBookMeta(doc) {
        const pick = sel => clean(doc.querySelector(`.desc ${sel}`)?.textContent) || null;
        return {
            author: pick(".author"),
            narrator: pick(".narrator"),
            format: pick(".format"),
            bitrate: pick(".bitrate"),
            abridged: pick(".is_abridged"),
        };
    }

    /**
     * Whether the release is one audio file or several, from parseTorrent's fileRows.
     * - Rows that don't end in a size ("This is a Multifile Torrent") are not files.
     * - When names have audio extensions only those are counted, so an .m4b with a
     *   cover and an .nfo is one file.
     * - One file holding at least singleFileShare of the counted size makes it single,
     *   so a 900 MB .m4b with a 2 MB sample .mp3 is still single.
     * The site's own "This is a Multifile Torrent" note is on single-file releases too,
     * so it is not used.
     * @returns {{single: boolean, trackCount: number, fileCount: number}|null}
     *   null when the page lists no files.
     */
    function detectFiles(fileRows) {
        const sizeRe = /^(.+?)\s+([\d.,]+)\s*(Bytes|KBs?|MBs?|GBs?|TBs?)$/i;
        const toMB = { b: 1 / 1048576, k: 1 / 1024, m: 1, g: 1024, t: 1048576 };

        const files = [];
        for (const text of fileRows) {
            const m = text.match(sizeRe);
            if (!m || text.includes("padding_file")) continue;
            files.push({ name: m[1].trim(), sizeMB: parseFloat(m[2].replace(/,/g, "")) * toMB[m[3][0].toLowerCase()] });
        }
        if (!files.length) return null;

        const audio = files.filter(f => AUDIO_EXT.test(f.name));
        const counted = audio.length ? audio : files;
        const total = counted.reduce((sum, f) => sum + f.sizeMB, 0);
        const largestShare = total > 0 ? Math.max(...counted.map(f => f.sizeMB)) / total : 1;
        const single = counted.length === 1 || largestShare >= settings.singleFileShare;

        return { single, trackCount: single ? 1 : counted.length, fileCount: files.length };
    }

    /**
     * Everything a script needs from one torrent page, as a small JSON-safe object.
     * @returns {{magnet: string|null, infoHash: string|null, title: string|null,
     *            trackerCount: number, layout: string|null, narrator: string|null,
     *            abridged: string|null, errors: string[]}}
     *   layout is a display label: "Single file", "12 tracks", or null when unknown.
     */
    function analyze(doc) {
        const parsed = parseTorrent(doc);
        const files = detectFiles(parsed.fileRows);
        const meta = parseBookMeta(doc);
        const result = {
            magnet: buildMagnet(parsed),
            infoHash: parsed.infoHash,
            title: parsed.title,
            trackerCount: parsed.trackers.length,
            layout: !files ? null : files.single ? "Single file" : `${files.trackCount} tracks`,
            narrator: meta.narrator,
            abridged: meta.abridged,
            errors: parsed.errors,
        };
        log.debug("analyze:", { ...result, files, meta });
        return result;
    }

    /* ════════════════════════ Fetching and caching ════════════════════════ */

    /** Point a link to another audiobookbay host (a mirror, or www vs no www) at the
     *  current origin, so the request is same-origin and isn't blocked. */
    function normalizeUrl(href, base = location.href) {
        const u = new URL(href, base);
        const here = new URL(base);
        if (u.origin !== here.origin && ABB_HOST.test(u.hostname)) {
            u.protocol = here.protocol;
            u.host = here.host;
        }
        u.hash = "";
        return u.href;
    }

    /** Fetch a page as a Document, with a timeout and retries (see fetchRetries). */
    async function fetchPage(url) {
        const retries = Math.max(0, Math.floor(Number(settings.fetchRetries) || 0));
        let lastErr = new Error("Request failed");
        for (let attempt = 0; attempt <= retries; attempt++) {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), settings.fetchTimeoutMs);
            const started = Date.now();
            try {
                const res = await fetch(url, { signal: ctrl.signal });
                if (!res.ok) {
                    const err = new Error(`HTTP ${res.status}${res.statusText ? " " + res.statusText : ""}`);
                    err.retryable = res.status >= 500 || res.status === 429;
                    throw err;
                }
                const doc = new DOMParser().parseFromString(await res.text(), "text/html");
                log.debug(`fetched ${url} in ${Date.now() - started} ms`);
                return doc;
            } catch (err) {
                const timedOut = err.name === "AbortError";
                lastErr = timedOut ? new Error(`Timed out after ${settings.fetchTimeoutMs} ms`) : err;
                const retryable = timedOut || err.retryable || err instanceof TypeError;
                if (!retryable || attempt === retries) break;
                log.warn(`${url}: ${lastErr.message}; trying again (${attempt + 1} of ${retries})`);
                await sleep(800 * (attempt + 1));
            } finally {
                clearTimeout(timer);
            }
        }
        throw lastErr;
    }

    // Full version in the key: a new release may change the cached shape.
    const CACHE_PREFIX = `abblib:${VERSION}:`;
    const inFlight = new Map();

    function cacheKey(url) {
        const u = new URL(url, location.href);
        return u.pathname + u.search;
    }

    /** A cached analyze() result for this URL, or null. Never makes a request. */
    function getCached(url) {
        if (!settings.cacheResults) return null;
        try {
            const hit = JSON.parse(sessionStorage.getItem(CACHE_PREFIX + cacheKey(url)));
            return hit && hit.magnet ? hit : null;
        } catch {
            return null;
        }
    }

    function setCached(url, value) {
        if (!settings.cacheResults) return;
        try {
            sessionStorage.setItem(CACHE_PREFIX + cacheKey(url), JSON.stringify(value));
        } catch (err) {
            log.debug("could not cache (storage full or blocked):", err.message);
        }
    }

    /**
     * Fetch and analyse a torrent page. Simultaneous calls for one page share one
     * request; results are cached for the session; failures are not cached, so they
     * can be retried. Rejects, after logging why, when the page can't be fetched or
     * no magnet can be built from it.
     */
    function resolveTorrent(href) {
        const url = normalizeUrl(href);
        const key = cacheKey(url);
        if (inFlight.has(key)) return inFlight.get(key);

        const cached = getCached(url);
        if (cached) log.debug(`cache hit: ${url}`);
        const promise = cached ? Promise.resolve(cached) : (async () => {
            try {
                const result = analyze(await fetchPage(url));
                if (!result.magnet) throw new Error(result.errors[0] || "Could not build a magnet link.");
                result.errors.forEach(e => log.warn(`${url}: ${e}`));
                if (!result.trackerCount) log.warn(`${url}: no trackers listed; the magnet relies on DHT.`);
                setCached(url, result);
                log.info(`magnet built: "${result.title}" (${result.trackerCount} trackers, ${result.layout || "layout unknown"})`);
                return result;
            } catch (err) {
                log.error(`${url}: ${err.message}`);
                throw err;
            }
        })();

        // Held only while the request is running: afterwards the session cache answers,
        // and a failure is free to be tried again.
        inFlight.set(key, promise);
        promise.catch(() => {}).finally(() => inFlight.delete(key));
        return promise;
    }

    /** Run worker over items with at most `limit` running at once. */
    async function runPool(items, limit, worker) {
        let next = 0;
        const lanes = Array.from({ length: Math.max(1, Math.min(Math.floor(Number(limit)) || 1, items.length)) }, async () => {
            while (next < items.length) await worker(items[next++]);
        });
        await Promise.all(lanes);
    }

    return Object.freeze({
        version: VERSION,
        configure,
        log,
        findInfoTable,
        parseTorrent,
        parseBookMeta,
        detectFiles,
        buildMagnet,
        analyze,
        normalizeHash,
        normalizeUrl,
        fetchPage,
        resolveTorrent,
        getCached,
        runPool,
    });
})();
