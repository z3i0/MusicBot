const axios = require('axios');
const Genius = require('genius-lyrics');
const config = require('../config');

const LYRICSPLUS_MIRRORS = [
    'https://lyricsplus.binimum.org',
    'https://lyricsplus.prjktla.workers.dev'
];

class LyricsManager {
    constructor() {
        this.cache = new Map(); // Cache lyrics by track URL / key
        this.cacheTimers = new Map(); // Track cache expiration timers

        // Initialize Genius client with optional token from config
        const geniusToken = config.genius?.clientSecret || config.genius?.clientId || null;
        this.geniusClient = geniusToken ? new Genius.Client(geniusToken) : new Genius.Client();

        // HTTP client with proper User-Agent header
        this.http = axios.create({
            timeout: 5000,
            headers: {
                'User-Agent': 'MusicBot/16.0.0 (https://github.com/umutxyp/MusicBot)'
            }
        });
    }

    getCacheKey(track) {
        if (!track) return 'unknown';
        const title = (track.title || '').toLowerCase().trim();
        const artist = (track.artist || track.uploader || '').toLowerCase().trim();
        return `${title}-${artist}` || title || 'unknown';
    }

    storeInCache(cacheKey, data, ttlMs = null) {
        if (!cacheKey) return;

        this.cache.set(cacheKey, data);

        if (this.cacheTimers.has(cacheKey)) {
            clearTimeout(this.cacheTimers.get(cacheKey));
        }

        const effectiveTtl = typeof ttlMs === 'number' ? ttlMs : (data ? 3600000 : 300000);

        const timer = setTimeout(() => {
            this.cache.delete(cacheKey);
            this.cacheTimers.delete(cacheKey);
        }, effectiveTtl);

        if (typeof timer.unref === 'function') {
            timer.unref();
        }

        this.cacheTimers.set(cacheKey, timer);
    }

    cleanTrackTitle(title = '') {
        return title
            .replace(/\(.*?\)/g, '') // Remove parentheses content like (Official Video)
            .replace(/\[.*?\]/g, '') // Remove brackets content like [Lyrics]
            .replace(/【.*?】/g, '') // Remove Japanese-style brackets
            .replace(/#\S+/g, '') // Remove hashtags
            .replace(/v[iï]de[oó]/gi, '')
            .replace(/official|audio|video|lyrics?|full\s?hd|hd|4k|8k|mv|m\/v|premiere|remastered|explicit/gi, '')
            .replace(/rotana|mazzika|melody|free\s?tv|التسجيل الرسمي|الأغنية الرسمية|كليب حصري|فيديو كليب|بالكلمات|كلمات/gi, '')
            .replace(/prod(\.)?\s?by.*?$/gi, '') // Remove producer credits
            .replace(/\b(?:ft\.?|feat\.?|featuring)\b.*$/gi, '') // Remove featured artists & trailing text
            .replace(/\|/g, ' ') // Replace pipe with space
            .replace(/\s{2,}/g, ' ') // Collapse multiple spaces
            .replace(/[,،\-–—:]\s*$/, '') // Trim trailing separators
            .trim();
    }

    /**
     * Splits artist and title from common video title patterns (e.g. "Artist - Title" or "Arabic | English")
     */
    extractArtistAndTitle(rawTitle = '', fallbackArtist = '') {
        const cleanFallbackArtist = (fallbackArtist || '')
            .replace(/\s-\sTopic$/i, '')
            .replace(/VEVO$/i, '')
            .replace(/Official$/i, '')
            .trim();

        // Handle bilingual pipe-separated YouTube titles like "شيرين - كدة يا قلبي | Sherine - Keda Ya Alby"
        const pipeParts = (rawTitle || '')
            .split('|')
            .map(p => this.cleanTrackTitle(p))
            .filter(Boolean);

        const primaryClean = pipeParts[0] || this.cleanTrackTitle(rawTitle);
        const altClean = pipeParts.length > 1 ? pipeParts[1] : null;

        const splitPair = (str) => {
            if (!str) return null;
            const m = str.match(/^(.*?)\s*[-–—:]\s*(.*)$/);
            if (m && m[1].trim() && m[2].trim()) {
                let titlePart = m[2].trim();
                // If title has bilingual comma-separated variants like "Estanna, استنى", keep the primary part
                const commaParts = titlePart.split(/[,،]/).map(s => s.trim()).filter(Boolean);
                if (commaParts.length > 1) {
                    titlePart = commaParts[0];
                }
                return { artist: m[1].trim(), title: titlePart };
            }
            return null;
        };

        const primaryPair = splitPair(primaryClean);
        const altPair = splitPair(altClean);

        if (primaryPair) {
            return {
                artist: primaryPair.artist,
                title: primaryPair.title,
                altArtist: altPair?.artist || null,
                altTitle: altPair?.title || null,
                fallbackArtist: cleanFallbackArtist
            };
        }

        if (altPair) {
            return {
                artist: altPair.artist,
                title: altPair.title,
                altArtist: null,
                altTitle: null,
                fallbackArtist: cleanFallbackArtist
            };
        }

        return {
            artist: cleanFallbackArtist,
            title: primaryClean,
            altArtist: null,
            altTitle: altClean,
            fallbackArtist: cleanFallbackArtist
        };
    }

    /**
     * Extract YouTube video ID from track object if available
     */
    extractYouTubeId(track) {
        if (!track) return null;
        if (track.id && /^[a-zA-Z0-9_-]{11}$/.test(track.id)) {
            return track.id;
        }
        const url = track.youtubeUrl || track.url || '';
        const match = url.match(/(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/);
        return match ? match[1] : null;
    }

    /**
     * Normalize strings for Unicode-safe comparison (supports Arabic, Latin, CJK, etc.)
     */
    normalizeString(str = '') {
        return str
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '') // Remove Latin diacritics
            .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // Remove Arabic tashkeel & tatweel
            .replace(/[أإآٱ]/g, 'ا') // Normalize Arabic alef variants
            .replace(/ة/g, 'ه') // Normalize taa marbuta
            .replace(/ى/g, 'ي') // Normalize alef maksura
            .replace(/[^\p{L}\p{N}\s]/gu, ' ') // Keep all Unicode letters & numbers
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Checks if a search result matches the track using fuzzy matching
     */
    isMatch(track, result) {
        if (!track || !result) return false;

        const rawTrackTitle = track.title || '';
        const rawTrackArtist = track.artist || track.uploader || '';
        const { artist: extractedArtist, title: extractedTitle } = this.extractArtistAndTitle(rawTrackTitle, rawTrackArtist);

        const normTrackTitle = this.normalizeString(rawTrackTitle);
        const normExtractedTitle = this.normalizeString(extractedTitle);
        const normExtractedArtist = this.normalizeString(extractedArtist);
        const normTrackArtist = this.normalizeString(rawTrackArtist.replace(/\s-\sTopic$/i, '').replace(/VEVO$/i, ''));

        const resultTitle = result.trackName || result.track_name || result.name || result.title || '';
        const resultArtist = result.artistName || result.artist_name || result.artist?.name || (typeof result.artist === 'string' ? result.artist : '') || '';

        const normResultTitle = this.normalizeString(resultTitle);
        const normResultArtist = this.normalizeString(resultArtist);

        if (!normResultTitle) return false;

        // Duration sanity check when both durations are known (reject wildly mismatched durations > 25s off)
        const trackDuration = Number(track.duration) || 0;
        const resultDuration = Number(result.duration) || (Number(result.trackTimeMillis) ? Math.round(result.trackTimeMillis / 1000) : 0);
        if (trackDuration > 0 && resultDuration > 0 && Math.abs(trackDuration - resultDuration) > 25) {
            return false;
        }

        // Direct exact match
        if (normResultTitle === normExtractedTitle || normResultTitle === normTrackTitle) {
            return true;
        }

        // Handle reversed "Title - Artist" YouTube titles (common in Arabic songs)
        if (normResultTitle === normExtractedArtist && (normResultArtist.includes(normExtractedTitle) || normTrackTitle.includes(normResultArtist))) {
            return true;
        }

        // Check if result title is contained in track title or vice versa
        const titleContained = normTrackTitle.includes(normResultTitle) ||
                               (normExtractedTitle && normExtractedTitle.includes(normResultTitle)) ||
                               (normExtractedTitle && normResultTitle.includes(normExtractedTitle));

        if (titleContained) {
            if (!normResultArtist || (!normExtractedArtist && !normTrackArtist)) return true;
            if (normTrackTitle.includes(normResultArtist) ||
                normTrackArtist.includes(normResultArtist) ||
                normExtractedArtist.includes(normResultArtist) ||
                normResultArtist.includes(normExtractedArtist)) {
                return true;
            }
            if (this.getSimilarity(normExtractedArtist, normResultArtist) > 0.6 ||
                this.getSimilarity(normTrackArtist, normResultArtist) > 0.6) {
                return true;
            }
        }

        // Fuzzy similarity checks
        const titleSim = Math.max(
            this.getSimilarity(normExtractedTitle, normResultTitle),
            this.getSimilarity(normTrackTitle, normResultTitle)
        );

        if (titleSim > 0.8) return true;

        if (titleSim > 0.5) {
            const artistSim = Math.max(
                this.getSimilarity(normExtractedArtist, normResultArtist),
                this.getSimilarity(normTrackArtist, normResultArtist)
            );
            if (artistSim > 0.6) return true;
        }

        return false;
    }

    /**
     * Simple Levenshtein-based similarity
     */
    getSimilarity(s1, s2) {
        if (!s1 || !s2) return 0;
        if (s1 === s2) return 1.0;

        if (s1.includes(s2) || s2.includes(s1)) {
            const shorterLen = Math.min(s1.length, s2.length);
            const longerLen = Math.max(s1.length, s2.length);
            if (longerLen > 0 && shorterLen / longerLen > 0.4) return 0.85;
        }

        const longer = s1.length > s2.length ? s1 : s2;
        const shorter = s1.length > s2.length ? s2 : s1;
        const longerLength = longer.length;

        if (longerLength === 0) return 1.0;

        const editDistance = this.levenshteinDistance(longer, shorter);
        return (longerLength - editDistance) / longerLength;
    }

    levenshteinDistance(s1, s2) {
        const costs = [];
        for (let i = 0; i <= s1.length; i++) {
            let lastValue = i;
            for (let j = 0; j <= s2.length; j++) {
                if (i === 0) costs[j] = j;
                else if (j > 0) {
                    let newValue = costs[j - 1];
                    if (s1.charAt(i - 1) !== s2.charAt(j - 1)) {
                        newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
                    }
                    costs[j - 1] = lastValue;
                    lastValue = newValue;
                }
            }
            if (i > 0) costs[s2.length] = lastValue;
        }
        return costs[s2.length];
    }

    /**
     * Convert parsed [{ time, text }] lines into standard LRC string
     */
    linesToLrc(parsedLines) {
        if (!Array.isArray(parsedLines) || parsedLines.length === 0) return null;
        return parsedLines
            .map(({ time, text }) => {
                const ms = Math.max(0, Math.round(time));
                const mins = Math.floor(ms / 60000);
                const secs = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
                return `[${String(mins).padStart(2, '0')}:${secs}] ${text}`;
            })
            .join('\n');
    }

    /**
     * Build lyrics data object with sync support
     */
    buildLyricsData(track, data = {}) {
        let parsed = Array.isArray(data.parsed) && data.parsed.length > 0 ? data.parsed : null;
        let synced = data.synced ?? null;
        let plain = data.plain ?? null;

        if (!parsed && synced) {
            parsed = this.parseLrc(synced);
        }

        if (parsed && parsed.length > 0) {
            parsed.sort((a, b) => a.time - b.time);
            if (!synced) {
                synced = this.linesToLrc(parsed);
            }
            if (!plain) {
                plain = parsed.map(l => l.text).join('\n');
            }
        }

        if (!plain && synced) {
            plain = synced.replace(/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g, '').trim();
        }

        if (!plain && !parsed) return null;

        return {
            plain,
            synced,
            parsed,
            source: data.source ?? null,
            artist: data.artist ?? track?.artist ?? track?.uploader ?? null,
            title: data.title ?? track?.title ?? null,
            album: data.album ?? null
        };
    }

    /**
     * Parses LRC format [mm:ss.xx] or [mm:ss.xxx] text into structured timestamps
     */
    parseLrc(lrc) {
        if (!lrc || typeof lrc !== 'string') return null;
        const lines = lrc.split(/\r?\n/);
        const parsed = [];

        for (const line of lines) {
            const timeTagRegex = /\[(\d{1,2}):(\d{2}(?:\.\d{1,3})?)\]/g;
            let match;
            const timestamps = [];

            while ((match = timeTagRegex.exec(line)) !== null) {
                const minutes = parseInt(match[1], 10);
                const seconds = parseFloat(match[2]);
                const time = Math.round((minutes * 60 + seconds) * 1000);
                timestamps.push(time);
            }

            if (timestamps.length > 0) {
                // Also strip inline word-sync tags like <00:12.34> if enhanced LRC
                const text = line
                    .replace(/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g, '')
                    .replace(/<\d{1,2}:\d{2}(?:\.\d{1,3})?>/g, '')
                    .replace(/\s+/g, ' ')
                    .trim();
                if (text) {
                    for (const time of timestamps) {
                        parsed.push({ time, text });
                    }
                }
            }
        }

        if (parsed.length === 0) return null;
        parsed.sort((a, b) => a.time - b.time);
        return parsed;
    }

    /**
     * Parse TTML timestamp (e.g. "01:23.456", "23.456", "00:01:23.456", "1234ms", "12.5s") into ms
     */
    parseTtmlTime(raw) {
        if (!raw || typeof raw !== 'string') return null;
        const val = raw.trim();
        if (/^\d+(?:\.\d+)?ms$/i.test(val)) {
            return Math.round(parseFloat(val));
        }
        if (/^\d+(?:\.\d+)?s$/i.test(val)) {
            return Math.round(parseFloat(val) * 1000);
        }
        const parts = val.split(':').map(Number);
        if (parts.some(Number.isNaN)) return null;
        if (parts.length === 3) {
            return Math.round(((parts[0] * 3600) + (parts[1] * 60) + parts[2]) * 1000);
        }
        if (parts.length === 2) {
            return Math.round(((parts[0] * 60) + parts[1]) * 1000);
        }
        if (parts.length === 1) {
            return Math.round(parts[0] * 1000);
        }
        return null;
    }

    decodeXmlEntities(str = '') {
        return str
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(parseInt(num, 10)))
            .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }

    /**
     * Parses TTML (Apple Music / BetterLyrics / lrc.red) into [{ time, text }]
     */
    parseTtml(ttml) {
        if (!ttml || typeof ttml !== 'string') return null;
        const parsed = [];
        const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
        let match;

        while ((match = pRegex.exec(ttml)) !== null) {
            const attrs = match[1];
            const inner = match[2];
            const beginMatch = attrs.match(/\bbegin="([^"]+)"/i);
            if (!beginMatch) continue;

            const time = this.parseTtmlTime(beginMatch[1]);
            if (time === null) continue;

            // Remove background vocal metadata tags if any, keep syllable text
            const stripped = inner
                .replace(/<span[^>]*ttm:role="x-bg"[^>]*>[\s\S]*?<\/span>/gi, '')
                .replace(/<br\s*\/?>/gi, ' ')
                .replace(/<[^>]+>/g, '');

            const text = this.decodeXmlEntities(stripped).replace(/\s+/g, ' ').trim();
            if (text) {
                parsed.push({ time, text });
            }
        }

        if (parsed.length === 0) return null;
        parsed.sort((a, b) => a.time - b.time);
        return parsed;
    }

    /**
     * Gets the lyric line for a specific time in ms
     */
    getLyricAtTime(lyricsData, timeMs) {
        if (!lyricsData || !lyricsData.parsed || lyricsData.parsed.length === 0) return null;

        const lines = lyricsData.parsed;
        let currentLine = null;

        for (let i = 0; i < lines.length; i++) {
            if (timeMs >= lines[i].time) {
                currentLine = lines[i].text;
            } else {
                break; // Lines are ordered by time
            }
        }

        return currentLine;
    }

    /**
     * Build normalized search queries for a track (handles "Artist - Title" and reversed "Title - Artist")
     */
    getSearchMeta(track) {
        const { artist, title, altArtist, altTitle, fallbackArtist } = this.extractArtistAndTitle(track.title, track.artist || track.uploader);
        const duration = track.duration ? Math.round(track.duration) : null;
        return {
            title: title || this.cleanTrackTitle(track.title || ''),
            artist: artist || fallbackArtist || '',
            altTitle: altTitle || null,
            altArtist: altArtist || null,
            fallbackArtist: fallbackArtist || '',
            duration
        };
    }

    /**
     * Fetch lyrics using LastWave-style multi-provider strategy:
     * 1. Race fast synced providers in parallel (LRCLIB, LyricsPlus, BetterLyrics, BiniLyrics/lrc.red, Apple Music)
     * 2. Fall back to YouTube Music (great for Arabic/regional tracks)
     * 3. Fall back to Genius (plain text)
     */
    async fetchLyrics(track) {
        if (!track || !track.title) return null;

        const cacheKey = this.getCacheKey(track);
        if (this.cache.has(cacheKey)) {
            return this.cache.get(cacheKey);
        }

        console.log(`🔍 Searching lyrics for: ${track.title} - ${track.artist || track.uploader || ''}`);

        // Tier 1: Run fast synced providers in parallel; pick the best synced result (or keep plain as backup)
        const syncedProviders = [
            { name: 'LRCLIB', fn: () => this.fetchFromLrclib(track) },
            { name: 'LyricsPlus', fn: () => this.fetchFromLyricsPlus(track) },
            { name: 'BetterLyrics', fn: () => this.fetchFromBetterLyrics(track) },
            { name: 'BiniLyrics', fn: () => this.fetchFromBiniLyrics(track) },
            { name: 'Apple Music', fn: () => this.fetchFromAppleMusic(track) }
        ];

        let plainFallback = null;

        const syncedWinner = await new Promise((resolve) => {
            let settled = false;
            let remaining = syncedProviders.length;

            for (const provider of syncedProviders) {
                provider.fn()
                    .then((res) => {
                        if (settled) return;
                        if (res && res.parsed && res.parsed.length > 0) {
                            settled = true;
                            resolve(res);
                            return;
                        }
                        if (res && res.plain && !plainFallback) {
                            plainFallback = res;
                        }
                    })
                    .catch(() => {})
                    .finally(() => {
                        remaining -= 1;
                        if (remaining === 0 && !settled) {
                            settled = true;
                            resolve(null);
                        }
                    });
            }
        });

        if (syncedWinner) {
            console.log(`✅ Lyrics found on ${syncedWinner.source} (synced, ${syncedWinner.parsed.length} lines)`);
            this.storeInCache(cacheKey, syncedWinner);
            return syncedWinner;
        }

        // If a Tier 1 provider returned plain lyrics, still try YouTube Music for synced/official lyrics first
        const ytMusicResult = await this.fetchFromYouTubeMusic(track);
        if (ytMusicResult && ytMusicResult.parsed && ytMusicResult.parsed.length > 0) {
            console.log(`✅ Lyrics found on YouTube Music (synced, ${ytMusicResult.parsed.length} lines)`);
            this.storeInCache(cacheKey, ytMusicResult);
            return ytMusicResult;
        }

        if (plainFallback) {
            console.log(`✅ Lyrics found on ${plainFallback.source} (plain)`);
            this.storeInCache(cacheKey, plainFallback);
            return plainFallback;
        }

        if (ytMusicResult && ytMusicResult.plain) {
            console.log(`✅ Lyrics found on YouTube Music (plain)`);
            this.storeInCache(cacheKey, ytMusicResult);
            return ytMusicResult;
        }

        // Tier 3: Final fallback to Genius (plain text)
        const geniusResult = await this.fetchFromGenius(track);
        if (geniusResult && geniusResult.plain) {
            console.log(`✅ Lyrics found on Genius (plain)`);
            this.storeInCache(cacheKey, geniusResult);
            return geniusResult;
        }

        // Cache null result to avoid repeated lookups
        this.storeInCache(cacheKey, null);
        return null;
    }

    async fetchFromLrclib(track) {
        try {
            const { artist, title, altArtist, altTitle, fallbackArtist, duration } = this.getSearchMeta(track);

            // Attempt 1: Direct /api/get exact lookup
            if (title && artist) {
                try {
                    const getParams = { track_name: title, artist_name: artist };
                    if (duration) getParams.duration = duration;

                    const directResponse = await this.http.get('https://lrclib.net/api/get', { params: getParams });
                    if (directResponse.data && (directResponse.data.plainLyrics || directResponse.data.syncedLyrics)) {
                        return this.buildLyricsData(track, {
                            plain: directResponse.data.plainLyrics,
                            synced: directResponse.data.syncedLyrics,
                            source: 'LRCLIB'
                        });
                    }
                } catch (_) {
                    // 404 if not exact, continue to search
                }
            }

            // Attempt 2: /api/search
            const searchUrl = 'https://lrclib.net/api/search';
            const attempts = [];

            if (title && artist) {
                attempts.push({ track_name: title, artist_name: artist });
                attempts.push({ q: `${artist} ${title}`.trim() });
            }
            if (altTitle && altArtist) {
                attempts.push({ track_name: altTitle, artist_name: altArtist });
                attempts.push({ q: `${altArtist} ${altTitle}`.trim() });
            }
            if (fallbackArtist && fallbackArtist !== artist && title) {
                attempts.push({ track_name: title, artist_name: fallbackArtist });
            }
            const cleanRawTitle = this.cleanTrackTitle(track.title);
            if (cleanRawTitle && cleanRawTitle !== title) {
                attempts.push({ q: cleanRawTitle });
            }
            if (title) {
                attempts.push({ q: title });
            }

            for (const params of attempts) {
                try {
                    const response = await this.http.get(searchUrl, { params });
                    if (Array.isArray(response.data) && response.data.length > 0) {
                        // Prefer synced match first
                        const syncedMatch = response.data.find(r => r.syncedLyrics && this.isMatch(track, r));
                        const match = syncedMatch || response.data.find(r => r.plainLyrics && this.isMatch(track, r));
                        if (match) {
                            return this.buildLyricsData(track, {
                                plain: match.plainLyrics,
                                synced: match.syncedLyrics,
                                source: 'LRCLIB'
                            });
                        }
                    }
                } catch (_) {}
            }

            return null;
        } catch (_) {
            return null;
        }
    }

    async fetchFromLyricsPlus(track) {
        const { artist, title, duration } = this.getSearchMeta(track);
        if (!title) return null;

        for (const base of LYRICSPLUS_MIRRORS) {
            try {
                const params = { title };
                if (artist) params.artist = artist;
                if (duration) params.duration = duration;

                const { data } = await this.http.get(`${base}/v2/lyrics/get`, { params });
                if (data && Array.isArray(data.lyrics) && data.lyrics.length > 0) {
                    const parsed = data.lyrics
                        .filter(l => l && typeof l.text === 'string' && l.text.trim() && typeof l.time === 'number')
                        .map(l => ({ time: Math.round(l.time), text: l.text.trim() }));

                    if (parsed.length > 0) {
                        return this.buildLyricsData(track, {
                            parsed,
                            source: `LyricsPlus (${data.metadata?.source || 'Synced'})`
                        });
                    }
                }
            } catch (_) {}
        }
        return null;
    }

    async fetchFromBetterLyrics(track) {
        const { artist, title, duration } = this.getSearchMeta(track);
        if (!title || !artist) return null;

        const endpoints = [
            'https://lyrics-api.boidu.dev/getLyrics',
            'https://lyrics-api.boidu.dev/ttml/getLyrics'
        ];

        for (const endpoint of endpoints) {
            try {
                const params = { s: title, a: artist };
                if (duration) params.d = duration;

                const { data } = await this.http.get(endpoint, { params });
                const raw = typeof data === 'string' ? data : (data?.ttml || data?.lyrics || null);
                if (!raw) continue;

                const parsed = raw.includes('<tt') || raw.includes('<p ')
                    ? this.parseTtml(raw)
                    : this.parseLrc(raw);

                if (parsed && parsed.length > 0) {
                    return this.buildLyricsData(track, {
                        parsed,
                        source: 'BetterLyrics'
                    });
                }
            } catch (_) {}
        }
        return null;
    }

    async fetchFromBiniLyrics(track) {
        const { artist, title } = this.getSearchMeta(track);
        if (!title) return null;

        try {
            const params = { title };
            if (artist) params.artist = artist;

            const { data } = await this.http.get('https://lyrics-api.binimum.org/', { params });
            const results = Array.isArray(data?.results) ? data.results : [];
            if (results.length === 0) return null;

            const match = results.find(r => r.lyricsUrl && this.isMatch(track, r));
            if (!match) return null;

            const docRes = await this.http.get(match.lyricsUrl, { responseType: 'text' });
            const raw = typeof docRes.data === 'string' ? docRes.data : '';
            if (!raw) return null;

            const parsed = raw.includes('<tt') || raw.includes('<p ')
                ? this.parseTtml(raw)
                : this.parseLrc(raw);

            if (parsed && parsed.length > 0) {
                return this.buildLyricsData(track, {
                    parsed,
                    source: 'BiniLyrics (lrc.red)'
                });
            }
        } catch (_) {}

        return null;
    }

    async fetchFromAppleMusic(track) {
        const { artist, title } = this.getSearchMeta(track);
        if (!title) return null;

        try {
            const term = artist ? `${artist} ${title}` : title;
            const searchRes = await this.http.get('https://itunes.apple.com/search', {
                params: { term, entity: 'song', limit: 5 }
            });

            const results = Array.isArray(searchRes.data?.results) ? searchRes.data.results : [];
            const match = results.find(r => r.trackId && this.isMatch(track, r));
            if (!match) return null;

            const { data } = await this.http.get('https://lyrics.paxsenix.org/apple-music/lyrics', {
                params: { id: String(match.trackId) }
            });

            if (!data) return null;

            if (data.lrc) {
                const res = this.buildLyricsData(track, {
                    synced: data.lrc,
                    plain: data.plain || null,
                    source: 'Apple Music'
                });
                if (res && res.parsed) return res;
            }

            if (data.ttmlContent) {
                const parsed = this.parseTtml(data.ttmlContent);
                if (parsed && parsed.length > 0) {
                    return this.buildLyricsData(track, {
                        parsed,
                        plain: data.plain || null,
                        source: 'Apple Music'
                    });
                }
            }

            if (Array.isArray(data.content) && data.content.length > 0) {
                const parsed = data.content
                    .map(line => {
                        const text = Array.isArray(line.text)
                            ? line.text.map(w => w.text || '').join(' ').trim()
                            : (typeof line.text === 'string' ? line.text.trim() : '');
                        const time = typeof line.timestamp === 'number' ? Math.round(line.timestamp) : null;
                        return (text && time !== null) ? { time, text } : null;
                    })
                    .filter(Boolean);

                if (parsed.length > 0) {
                    return this.buildLyricsData(track, {
                        parsed,
                        plain: data.plain || null,
                        source: 'Apple Music'
                    });
                }
            }

            if (data.plain) {
                return this.buildLyricsData(track, {
                    plain: data.plain,
                    source: 'Apple Music'
                });
            }
        } catch (_) {}

        return null;
    }

    async fetchFromYouTubeMusic(track) {
        const videoId = this.extractYouTubeId(track);
        if (!videoId) return null;

        try {
            const context = {
                client: {
                    clientName: 'WEB_REMIX',
                    clientVersion: '1.20241118.01.00',
                    hl: 'en',
                    gl: 'US'
                }
            };

            const nextRes = await this.http.post(
                'https://music.youtube.com/youtubei/v1/next?prettyPrint=false',
                { videoId, context },
                { headers: { 'Content-Type': 'application/json' } }
            );

            const tabs = nextRes.data?.contents?.singleColumnMusicWatchNextResultsRenderer
                ?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs || [];

            let lyricsBrowseId = null;
            for (const tab of tabs) {
                const browseId = tab?.tabRenderer?.endpoint?.browseEndpoint?.browseId;
                if (browseId && browseId.startsWith('MPLYt')) {
                    lyricsBrowseId = browseId;
                    break;
                }
            }

            if (!lyricsBrowseId) return null;

            const browseRes = await this.http.post(
                'https://music.youtube.com/youtubei/v1/browse?prettyPrint=false',
                { browseId: lyricsBrowseId, context },
                { headers: { 'Content-Type': 'application/json' } }
            );

            // Check timed lyrics first (if available)
            const timedData = browseRes.data?.contents?.elementRenderer?.newElement?.type?.componentType
                ?.model?.timedLyricsModel?.lyricsData?.timedLyricsData;
            if (Array.isArray(timedData) && timedData.length > 0) {
                const parsed = timedData
                    .filter(l => l?.lyricLine && l?.cueRange?.startTimeMilliseconds != null)
                    .map(l => ({
                        time: parseInt(l.cueRange.startTimeMilliseconds, 10),
                        text: l.lyricLine.trim()
                    }))
                    .filter(l => !Number.isNaN(l.time) && l.text);

                if (parsed.length > 0) {
                    return this.buildLyricsData(track, {
                        parsed,
                        source: 'YouTube Music'
                    });
                }
            }

            // Plain lyrics from musicDescriptionShelfRenderer
            const sections = browseRes.data?.contents?.sectionListRenderer?.contents || [];
            for (const section of sections) {
                const runs = section?.musicDescriptionShelfRenderer?.description?.runs;
                if (Array.isArray(runs) && runs.length > 0) {
                    const plain = runs.map(r => r.text || '').join('').trim();
                    if (plain) {
                        return this.buildLyricsData(track, {
                            plain,
                            source: 'YouTube Music'
                        });
                    }
                }
            }
        } catch (_) {}

        return null;
    }

    async fetchFromGenius(track) {
        try {
            const { artist, title, fallbackArtist } = this.extractArtistAndTitle(track.title, track.artist || track.uploader);
            const searchArtist = artist || fallbackArtist || '';
            const searchTitle = title || this.cleanTrackTitle(track.title || '');

            if (!searchTitle) return null;

            const queries = [];
            if (searchArtist) {
                queries.push(`${searchArtist} ${searchTitle}`);
            }
            queries.push(searchTitle);

            for (const query of queries) {
                try {
                    const searches = await this.geniusClient.songs.search(query);
                    if (!searches || searches.length === 0) continue;

                    const matchingSong = searches.find(s => this.isMatch(track, s));
                    if (!matchingSong) continue;

                    const lyrics = await matchingSong.lyrics();
                    if (!lyrics) continue;

                    const cleanedLyrics = this.cleanGeniusLyrics(lyrics);
                    if (!cleanedLyrics) continue;

                    return this.buildLyricsData(track, {
                        plain: cleanedLyrics,
                        source: 'Genius'
                    });
                } catch (_) {
                    // Try next query
                }
            }

            return null;
        } catch (_) {
            return null;
        }
    }

    cleanGeniusLyrics(lyrics) {
        if (!lyrics) return null;

        let cleaned = lyrics;

        // Step 1: Remove contributor/translation header
        cleaned = cleaned.replace(/^\d+\s+Contributors.*?Lyrics(<[^>]+>)*\s*/is, '');

        // Step 2: Remove HTML tags
        cleaned = cleaned.replace(/<[^>]*>/g, '');

        // Step 3: Remove description paragraphs
        cleaned = cleaned.replace(/^[^\[]+?\.{3}\s*Read More\s*/im, '');

        // Step 4: Remove bracketed descriptions with quotes
        cleaned = cleaned.replace(/\[[""][^\]]{50,}\]/g, '');

        // Step 5: Clean up whitespace
        cleaned = cleaned.replace(/\n{3,}/g, '\n\n');
        cleaned = cleaned.trim();

        return cleaned || null;
    }

    /**
     * Format full lyrics for display (with pagination support)
     * @param {Object} lyricsData - Lyrics data
     * @param {number} maxLength - Max character length per page
     * @returns {Array<string>} Array of lyric pages
     */
    formatFullLyrics(lyricsData, maxLength = 4000) {
        if (!lyricsData) return [];

        const text = lyricsData.plain || lyricsData.synced?.replace(/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g, '') || '';
        if (!text) return [];

        const pages = [];
        const lines = text.split('\n').filter(line => line.trim());

        let currentPage = '';
        for (const line of lines) {
            if ((currentPage + line + '\n').length > maxLength) {
                if (currentPage) pages.push(currentPage.trim());
                currentPage = line + '\n';
            } else {
                currentPage += line + '\n';
            }
        }

        if (currentPage) pages.push(currentPage.trim());

        return pages;
    }

    /**
     * Clear cache
     */
    clearCache() {
        this.cache.clear();
        for (const timer of this.cacheTimers.values()) {
            clearTimeout(timer);
        }
        this.cacheTimers.clear();
    }
}

module.exports = new LyricsManager();
