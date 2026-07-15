// ==UserScript==
// @name         ABB Magnet Library
// @namespace    https://github.com/
// @version      1.0
// @description  Shared parsing/magnet-building functions for AudioBook Bay userscripts. Not meant to run standalone — include it via @require in abb-page.user.js and abb-list.user.js.
// ==/UserScript==

var ABBLib = (function () {
    'use strict';

    function log(...args) {
        console.log(`[ABB Lib ${new Date().toLocaleTimeString()}]`, ...args);
    }

    function warn(...args) {
        console.warn(`[ABB Lib ${new Date().toLocaleTimeString()}]`, ...args);
    }

    /**
     * Parse a torrent detail page (Document) and extract info hash, title, and trackers.
     * @param {Document} doc
     * @returns {{infoHash: string|null, title: string|null, trackers: string[], errors: string[]}}
     */
    function parseTorrentDocument(doc) {
        const errors = [];
        const data = { trackers: [] };

        const rows = doc.querySelectorAll("table tr");

        if (!rows.length) {
            errors.push("No torrent information table found.");
            return { infoHash: null, title: null, trackers: [], errors };
        }

        rows.forEach(row => {
            const cells = row.querySelectorAll("td");
            if (cells.length < 2) return;

            const key = cells[0].textContent.trim();
            const value = cells[1].textContent.trim();
            if (!key || !value) return;

            if (key === "Tracker:") {
                data.trackers.push(value);
            } else {
                data[key] = value;
            }
        });

        let infoHash = data["Info Hash:"]?.replace(/\s+/g, "").trim() || null;

        if (!infoHash) {
            errors.push("No info hash found.");
        } else if (!/^[a-fA-F0-9]{40}$/.test(infoHash)) {
            errors.push(`Invalid info hash: ${infoHash}`);
            infoHash = null;
        }

        const title =
            doc.querySelector("h1")?.textContent.trim() ||
            doc.title.replace(/\s*\|\s*AudioBook Bay.*$/i, "").trim() ||
            null;

        if (!title) {
            errors.push("Could not determine torrent title.");
        }

        return { infoHash, title, trackers: data.trackers.filter(Boolean), errors };
    }

    /**
     * Build a magnet URI from parsed torrent data.
     * @param {{infoHash: string, title: string, trackers?: string[]}} parsed
     * @returns {string|null}
     */
    function buildMagnet({ infoHash, title, trackers = [] }) {
        if (!infoHash || !/^[a-fA-F0-9]{40}$/.test(infoHash)) {
            warn("buildMagnet: invalid or missing info hash.");
            return null;
        }
        if (!title) {
            warn("buildMagnet: missing title.");
            return null;
        }

        const magnet =
            "magnet:?xt=urn:btih:" +
            infoHash +
            "&dn=" +
            encodeURIComponent(title) +
            trackers
                .filter(Boolean)
                .map(tracker => "&tr=" + encodeURIComponent(tracker))
                .join("");

        if (!magnet.startsWith("magnet:?xt=urn:btih:")) {
            warn("Generated magnet link failed validation.");
            return null;
        }

        return magnet;
    }

    /**
     * Fetch a torrent detail page and return it as a parsed Document.
     * Same-origin request, so no special userscript permissions are required.
     * @param {string} url
     * @returns {Promise<Document>}
     */
    async function fetchTorrentPage(url) {
        const response = await fetch(url, { credentials: "same-origin" });
        if (!response.ok) {
            throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
        }
        const html = await response.text();
        const parser = new DOMParser();
        return parser.parseFromString(html, "text/html");
    }

    /**
     * Parse book metadata (author, narrator, format, bitrate, abridged status)
     * from a torrent detail page. Returns null if the description block isn't found.
     * @param {Document} doc
     * @returns {{author: string|null, narrator: string|null, format: string|null, bitrate: string|null, abridged: string|null}|null}
     */
    function parseBookMeta(doc) {
        const desc = doc.querySelector(".desc");
        if (!desc) return null;

        return {
            author: desc.querySelector(".author")?.textContent.trim() || null,
            narrator: desc.querySelector(".narrator")?.textContent.trim() || null,
            format: desc.querySelector(".format")?.textContent.trim() || null,
            bitrate: desc.querySelector(".bitrate")?.textContent.trim() || null,
            abridged: desc.querySelector(".is_abridged")?.textContent.trim() || null,
        };
    }

    return { parseTorrentDocument, buildMagnet, fetchTorrentPage, parseBookMeta, log, warn };
})();
