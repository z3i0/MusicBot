const axios = require('axios');

/**
 * ArtworkManager
 * High-resolution official track artwork resolver inspired by LastWave-Desktop's
 * ArtworkResolver + OfficialArtworkService pipeline.
 *
 * Resolution order:
 *  1. Already-official catalog CDN URL (Apple/iTunes, Spotify, Deezer) -> upscale directly
 *  2. iTunes Search API (free, no key, mzstatic.com -> 1200x1200)
 *  3. Deezer Public API (free, no key, dzcdn.net -> 1000x1000)
 *  4. Fallback to original track thumbnail (e.g., YouTube/SoundCloud)
 */

const OFFICIAL_CDN_HOSTS = [
    'mzstatic.com',
    'apple.com',
    'scdn.co',
    'spotifycdn.com',
    'dzcdn.net',
    'deezer.com',
    'qobuz.com',
    'tidal.com',
];

const ALLOWED_IMAGE_HOSTS = [
    ...OFFICIAL_CDN_HOSTS,
    'ytimg.com',
    'googleusercontent.com',
    'ggpht.com',
    'sndcdn.com',
    'imgur.com',
];

const GENERIC_ARTIST_PATTERNS = [
    /^unknown(\s+artist)?$/i,
    /^various(\s+artists)?$/i,
    /\bvevo$/i,
    /\bofficial$/i,
    /\bmusic$/i,
    /\brecords$/i,
    /\btv$/i,
];

// Regexes for cleaning noisy YouTube/SoundCloud titles
const PAREN_NOISE_RE = /\s*[\(\[【（][^)\]】）]*(?:official|video|audio|lyric|lyrics|visualizer|remaster|remastered|hd|4k|hq|live|explicit|clean|prod\.?|ft\.?|feat\.?|featuring|mv|m\/v|clip|music\s*video|full\s*song|audio\s*only|كليب|فيديو|حصريا|حصرياً|كلمات|النسخة\s*الأصلية)[^)\]】）]*[\)\]】）]/giu;
const TRAILING_NOISE_RE = /\s*[-–—|]\s*(?:official|music\s*video|official\s*video|official\s*audio|lyrics?|visualizer|remaster(?:ed)?|hd|4k|full\s*audio|حصريا|حصرياً|فيديو\s*كليب|كلمات).*$/iu;
const FEAT_INLINE_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.+$/iu;
const TOPIC_SUFFIX_RE = /\s*-\s*topic$/i;
const WHITESPACE_RE = /\s+/g;

// CDN upscaling regexes
const MZSTATIC_SIZE_RE = /\/\d+x\d+bb\.(jpg|jpeg|png|webp)(\?.*)?$/i;
const DEEZER_SIZE_RE = /(\/images\/(?:cover|artist)\/[0-9a-f]+\/)\d+x\d+-/i;
const SPOTIFY_SIZE_RE = /ab67616d0000(?:1e02|4851|b273)/i;
const GUSER_SIZE_RE = /=w\d+-h\d+[^&\s]*/i;

class ArtworkManager {
    constructor() {
        this.http = axios.create({
            timeout: 3500,
            headers: {
                'User-Agent': 'MusicBot-ArtworkResolver/1.0',
                'Accept': 'application/json',
            },
            maxRedirects: 2,
            validateStatus: (status) => status >= 200 && status < 500,
        });

        // Bounded LRU caches (key -> { url, source, expiresAt })
        this.cache = new Map();
        this.maxCacheEntries = 500;
        this.hitTtlMs = 24 * 60 * 60 * 1000;   // 24 hours
        this.missTtlMs = 2 * 60 * 60 * 1000;   // 2 hours

        // In-flight deduplication (key -> Promise)
        this.inflight = new Map();

        // Circuit breakers per provider (timestamp ms until retry)
        this.providerBackoffUntil = {
            itunes: 0,
            deezer: 0,
        };
        this.backoffDurationMs = 5 * 60 * 1000; // 5 minutes on 403/429
    }

    // ==================== URL VALIDATION & UPSCALING ====================

    /**
     * Validates that a fallback URL is a safe HTTPS URL (blocks javascript:, data:, etc.).
     */
    sanitizeFallbackUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return null;
        let trimmed = rawUrl.trim();
        if (!trimmed) return null;
        if (trimmed.startsWith('//')) trimmed = `https:${trimmed}`;
        else if (trimmed.startsWith('http://')) trimmed = `https://${trimmed.slice(7)}`;
        try {
            const parsed = new URL(trimmed);
            return parsed.protocol === 'https:' ? parsed.toString() : null;
        } catch {
            return null;
        }
    }

    /**
     * Validates an image URL against an HTTPS allow-list of known media CDNs.
     */
    normalizeUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return null;
        let trimmed = rawUrl.trim();
        if (!trimmed) return null;

        if (trimmed.startsWith('//')) {
            trimmed = `https:${trimmed}`;
        } else if (trimmed.startsWith('http://')) {
            trimmed = `https://${trimmed.slice(7)}`;
        }

        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            return null;
        }

        if (parsed.protocol !== 'https:') return null;

        const host = parsed.hostname.toLowerCase();
        const isAllowed = ALLOWED_IMAGE_HOSTS.some(
            (allowed) => host === allowed || host.endsWith(`.${allowed}`)
        );
        if (!isAllowed) return null;

        return parsed.toString();
    }

    isOfficialCdn(url) {
        if (!url) return false;
        try {
            const host = new URL(url).hostname.toLowerCase();
            return OFFICIAL_CDN_HOSTS.some(
                (allowed) => host === allowed || host.endsWith(`.${allowed}`)
            );
        } catch {
            return false;
        }
    }

    /**
     * Upgrades known catalog CDN URLs to sharp, Discord-friendly high resolution.
     */
    upgradeArtworkUrl(rawUrl) {
        const url = this.normalizeUrl(rawUrl);
        if (!url) return null;

        // Apple / iTunes: 1200x1200 is crisp in Discord embeds & fast to load
        if (url.includes('mzstatic.com') && MZSTATIC_SIZE_RE.test(url)) {
            return url.replace(MZSTATIC_SIZE_RE, '/1200x1200bb.jpg');
        }

        // Deezer: 1000x1000 studio cover
        if ((url.includes('dzcdn.net') || url.includes('deezer.com')) && DEEZER_SIZE_RE.test(url)) {
            return url.replace(DEEZER_SIZE_RE, '$11000x1000-');
        }

        // Spotify: upgrade small thumbnails (64px/300px) to 640px (ab67616d0000b273)
        // Note: b273 is guaranteed across all Spotify tracks (82c1 can 404 on older releases)
        if ((url.includes('scdn.co') || url.includes('spotifycdn.com')) && SPOTIFY_SIZE_RE.test(url)) {
            return url.replace(SPOTIFY_SIZE_RE, 'ab67616d0000b273');
        }

        // YouTube Music square art (lh3.googleusercontent.com)
        if (url.includes('googleusercontent.com') && GUSER_SIZE_RE.test(url)) {
            return url.replace(GUSER_SIZE_RE, '=w800-h800-l90-rj');
        }

        return url;
    }

    // ==================== QUERY CLEANING & MATCHING ====================

    cleanTitle(rawTitle) {
        if (typeof rawTitle !== 'string') return '';
        return rawTitle
            .replace(PAREN_NOISE_RE, ' ')
            .replace(TRAILING_NOISE_RE, '')
            .replace(FEAT_INLINE_RE, '')
            .replace(/["'“”‘’`]/g, '')
            .replace(WHITESPACE_RE, ' ')
            .trim();
    }

    cleanArtist(rawArtist) {
        if (typeof rawArtist !== 'string') return '';
        let cleaned = rawArtist
            .replace(TOPIC_SUFFIX_RE, '')
            .replace(/\s*vevo$/i, '')
            .replace(/\s*official$/i, '')
            .replace(WHITESPACE_RE, ' ')
            .trim();

        if (GENERIC_ARTIST_PATTERNS.some((re) => re.test(cleaned))) {
            return '';
        }
        return cleaned;
    }

    /**
     * Extracts clean { title, artist, altArtists } from a track object.
     * Handles YouTube titles formatted as "Artist - Track Title" (including mixed Arabic/English scripts).
     */
    extractQueryParts(track) {
        const rawTitle = String(track?.title || '').trim();
        let artist = this.cleanArtist(track?.artist || '');
        let title = this.cleanTitle(rawTitle);
        const altArtists = [];

        // If title contains "Artist - Song", extract clean song title & keep both artist forms
        const splitMatch = title.match(/^([^–—\-|]{2,45})\s*[-–—|]\s*(.{2,})$/);
        if (splitMatch) {
            const left = this.cleanArtist(splitMatch[1]);
            const right = this.cleanTitle(splitMatch[2]);
            if (left && right) {
                if (!artist) {
                    artist = left;
                    title = right;
                } else {
                    const leftNorm = this.normalizeForCompare(left);
                    const artistNorm = this.normalizeForCompare(artist);
                    const sameArtist = leftNorm && artistNorm && (leftNorm.includes(artistNorm) || artistNorm.includes(leftNorm));
                    const mixedScript = /[\u0600-\u06FF]/.test(left) !== /[\u0600-\u06FF]/.test(artist);

                    if (sameArtist || mixedScript) {
                        if (mixedScript) altArtists.push(left);
                        title = right;
                    }
                }
            }
        }

        return { title, artist, altArtists };
    }

    /**
     * Normalizes text for comparison while preserving Unicode letters (including Arabic).
     */
    normalizeForCompare(str) {
        if (typeof str !== 'string') return '';
        return str
            .toLowerCase()
            // Normalize Arabic Alef/Ya/Ta Marbuta variants and strip Arabic diacritics (tashkeel)
            .replace(/[\u064B-\u065F\u0670]/g, '')
            .replace(/[أإآ]/g, 'ا')
            .replace(/ى/g, 'ي')
            .replace(/ة/g, 'ه')
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^\p{L}\p{N}]+/gu, ' ')
            .replace(WHITESPACE_RE, ' ')
            .trim();
    }

    tokenSimilarity(a, b) {
        const normA = this.normalizeForCompare(a);
        const normB = this.normalizeForCompare(b);
        if (!normA || !normB) return 0;
        if (normA === normB) return 1.0;
        if (normA.includes(normB) || normB.includes(normA)) {
            const minLen = Math.min(normA.length, normB.length);
            const maxLen = Math.max(normA.length, normB.length);
            return 0.75 + 0.25 * (minLen / maxLen);
        }

        const tokensA = new Set(normA.split(' ').filter((t) => t.length > 1));
        const tokensB = new Set(normB.split(' ').filter((t) => t.length > 1));
        if (tokensA.size === 0 || tokensB.size === 0) return 0;

        let overlap = 0;
        for (const t of tokensA) {
            if (tokensB.has(t)) overlap++;
        }
        return (2 * overlap) / (tokensA.size + tokensB.size);
    }

    scoreCandidate(query, candidate, targetDurationSec = 0) {
        const titleScore = this.tokenSimilarity(query.title, candidate.title);
        if (titleScore < 0.45) return 0;

        let score = titleScore * 0.65;

        const artistCandidates = [query.artist, ...(query.altArtists || [])].filter(Boolean);
        if (artistCandidates.length > 0) {
            const artistScore = Math.max(
                ...artistCandidates.map((a) => this.tokenSimilarity(a, candidate.artist))
            );
            score += artistScore * 0.35;
            // If we have an artist and neither artist nor title is a strong match, reject
            if (artistScore < 0.25 && titleScore < 0.8) {
                return 0;
            }
        } else {
            // Without an artist, require a stronger title match
            if (titleScore < 0.7) return 0;
            score = titleScore;
        }

        // Duration sanity check when both durations are known
        if (targetDurationSec > 20 && candidate.durationSec > 20) {
            const diff = Math.abs(targetDurationSec - candidate.durationSec);
            if (diff <= 10) {
                score += 0.1;
            } else if (diff > 60) {
                score -= 0.25;
            }
        }

        return Math.max(0, Math.min(1.1, score));
    }

    // ==================== CACHE HELPERS ====================

    getCacheKey(query) {
        const t = this.normalizeForCompare(query.title);
        const a = this.normalizeForCompare(query.artist);
        return `${a}|${t}`;
    }

    getFromCache(key) {
        const entry = this.cache.get(key);
        if (!entry) return undefined;
        if (Date.now() > entry.expiresAt) {
            this.cache.delete(key);
            return undefined;
        }
        // Refresh LRU order
        this.cache.delete(key);
        this.cache.set(key, entry);
        return entry;
    }

    setCache(key, url, source) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        } else if (this.cache.size >= this.maxCacheEntries) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
                this.cache.delete(oldestKey);
            }
        }
        this.cache.set(key, {
            url: url || null,
            source: source || null,
            expiresAt: Date.now() + (url ? this.hitTtlMs : this.missTtlMs),
        });
    }

    // ==================== PROVIDERS ====================

    async searchITunes(query, targetDurationSec) {
        if (Date.now() < this.providerBackoffUntil.itunes) return null;

        const term = query.artist ? `${query.artist} ${query.title}` : query.title;
        try {
            const res = await this.http.get('https://itunes.apple.com/search', {
                params: {
                    term,
                    media: 'music',
                    entity: 'song',
                    limit: 6,
                },
            });

            if (res.status === 403 || res.status === 429) {
                this.providerBackoffUntil.itunes = Date.now() + this.backoffDurationMs;
                return null;
            }
            if (res.status !== 200 || !Array.isArray(res.data?.results)) return null;

            let best = null;
            let bestScore = 0;

            for (const item of res.data.results) {
                const rawArt = item?.artworkUrl100 || item?.artworkUrl60;
                if (!rawArt) continue;

                const candidate = {
                    title: item.trackName || '',
                    artist: item.artistName || '',
                    durationSec: item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 0,
                };
                const score = this.scoreCandidate(query, candidate, targetDurationSec);
                if (score > bestScore) {
                    bestScore = score;
                    best = {
                        url: this.upgradeArtworkUrl(rawArt),
                        source: 'itunes',
                        score,
                    };
                }
            }

            return best && best.url && best.score >= 0.62 ? best : null;
        } catch {
            return null;
        }
    }

    async searchDeezer(query, targetDurationSec) {
        if (Date.now() < this.providerBackoffUntil.deezer) return null;

        const q = query.artist ? `${query.artist} ${query.title}` : query.title;
        try {
            const res = await this.http.get('https://api.deezer.com/search', {
                params: {
                    q,
                    limit: 6,
                },
            });

            if (res.status === 403 || res.status === 429) {
                this.providerBackoffUntil.deezer = Date.now() + this.backoffDurationMs;
                return null;
            }
            if (res.status !== 200 || !Array.isArray(res.data?.data)) return null;

            let best = null;
            let bestScore = 0;

            for (const item of res.data.data) {
                const rawArt = item?.album?.cover_xl || item?.album?.cover_big || item?.album?.cover_medium;
                if (!rawArt) continue;

                const candidate = {
                    title: item.title || item.title_short || '',
                    artist: item?.artist?.name || '',
                    durationSec: Number(item.duration) || 0,
                };
                const score = this.scoreCandidate(query, candidate, targetDurationSec);
                if (score > bestScore) {
                    bestScore = score;
                    best = {
                        url: this.upgradeArtworkUrl(rawArt),
                        source: 'deezer',
                        score,
                    };
                }
            }

            return best && best.url && best.score >= 0.62 ? best : null;
        } catch {
            return null;
        }
    }

    // ==================== PUBLIC API ====================

    /**
     * Resolves the highest-quality official artwork URL for a track.
     * Always safe: never throws, returns upgraded original thumbnail on miss.
     *
     * @param {object} track - Track object ({ title, artist, thumbnail, duration, platform })
     * @returns {Promise<{ url: string|null, source: string, upgraded: boolean }>}
     */
    async resolveArtwork(track) {
        if (!track || typeof track !== 'object') {
            return { url: null, source: 'none', upgraded: false };
        }

        const existingRaw = track.thumbnail || null;
        const existingSafe = this.sanitizeFallbackUrl(existingRaw);
        const existingUpgraded = this.upgradeArtworkUrl(existingRaw);
        const fallbackUrl = existingUpgraded || existingSafe;

        // 1. If track already has an official studio CDN cover (Spotify/Apple/Deezer), just upscale it
        if (existingUpgraded && this.isOfficialCdn(existingUpgraded)) {
            return {
                url: existingUpgraded,
                source: 'catalog-cdn',
                upgraded: existingUpgraded !== existingRaw,
            };
        }

        // Skip external catalog lookup for direct audio files without meaningful metadata
        if (track.platform === 'direct') {
            return { url: fallbackUrl, source: 'fallback', upgraded: false };
        }

        const query = this.extractQueryParts(track);
        if (!query.title || query.title.length < 2) {
            return { url: fallbackUrl, source: 'fallback', upgraded: false };
        }

        const cacheKey = this.getCacheKey(query);
        const cached = this.getFromCache(cacheKey);
        if (cached !== undefined) {
            if (cached.url) {
                return { url: cached.url, source: cached.source, upgraded: cached.url !== existingRaw };
            }
            return { url: fallbackUrl, source: 'fallback-cached', upgraded: false };
        }

        // Deduplicate concurrent lookups for the same track
        if (this.inflight.has(cacheKey)) {
            const shared = await this.inflight.get(cacheKey);
            if (shared && shared.url) {
                return { url: shared.url, source: shared.source, upgraded: shared.url !== existingRaw };
            }
            return { url: fallbackUrl, source: 'fallback', upgraded: false };
        }

        const durationSec = Number(track.duration) || 0;
        const lookupPromise = (async () => {
            try {
                // Waterfall: iTunes first (sharpest catalog), then Deezer
                let match = await this.searchITunes(query, durationSec);
                if (!match) {
                    match = await this.searchDeezer(query, durationSec);
                }

                // If mixed-script artist/title didn't match, retry with altArtist + title
                if (!match && query.altArtists && query.altArtists.length > 0) {
                    const altQuery = { ...query, artist: query.altArtists[0] };
                    match = await this.searchITunes(altQuery, durationSec)
                        || await this.searchDeezer(altQuery, durationSec);
                }

                if (match && match.url) {
                    this.setCache(cacheKey, match.url, match.source);
                    return match;
                }

                this.setCache(cacheKey, null, null);
                return null;
            } finally {
                this.inflight.delete(cacheKey);
            }
        })();

        this.inflight.set(cacheKey, lookupPromise);
        const resolved = await lookupPromise;

        if (resolved && resolved.url) {
            return {
                url: resolved.url,
                source: resolved.source,
                upgraded: resolved.url !== existingRaw,
            };
        }

        return {
            url: fallbackUrl,
            source: 'fallback',
            upgraded: Boolean(existingUpgraded && existingUpgraded !== existingRaw),
        };
    }
}

module.exports = new ArtworkManager();
