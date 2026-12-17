const youtubedl = require('youtube-dl-exec');
const config = require('../config');
const LanguageManager = require('./LanguageManager');
const axios = require('axios');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const CookieManager = require('./CookieManager');

// Persistent Keep-Alive HTTP client to avoid repeated TCP/TLS handshakes on YouTube scraping
const ytAxios = axios.create({
    timeout: 7000,
    httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16 }),
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16 }),
});

// Bounded in-memory caches for search, info, and direct stream URLs
const searchCache = new Map();
const infoCache = new Map();
const streamCache = new Map();
const inFlightStreams = new Map(); // Deduplicate concurrent yt-dlp getStream calls for the same URL
const CACHE_TTL = 20 * 60 * 1000; // 20 minutes for search/info
const STREAM_CACHE_TTL = 2 * 60 * 60 * 1000; // 2 hours for stream URLs (also checks URL expire param)
const MAX_CACHE_ENTRIES = 200;

function setBoundedCache(cache, key, data, expiresAt = null) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, { data, timestamp: Date.now(), expiresAt });
    if (cache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
    }
}

function getStreamCacheExpiry(url) {
    let expiresAt = Date.now() + STREAM_CACHE_TTL;
    try {
        const match = typeof url === 'string' && url.match(/[?&]expire=(\d+)/);
        if (match) {
            // Keep a 5-minute safety margin before YouTube's actual expiration
            const urlExpireMs = (parseInt(match[1], 10) - 300) * 1000;
            if (urlExpireMs > Date.now() && urlExpireMs < expiresAt) {
                expiresAt = urlExpireMs;
            }
        }
    } catch (_) {}
    return expiresAt;
}

function getCachedStream(url) {
    const entry = streamCache.get(url);
    if (!entry) return null;
    const now = Date.now();
    if ((entry.expiresAt && now >= entry.expiresAt) || now - entry.timestamp >= STREAM_CACHE_TTL) {
        streamCache.delete(url);
        return null;
    }
    return entry.data;
}

// Periodically evict expired entries so idle bots stay lean in RAM
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of searchCache) {
        if (now - v.timestamp >= CACHE_TTL) searchCache.delete(k);
    }
    for (const [k, v] of infoCache) {
        if (now - v.timestamp >= CACHE_TTL) infoCache.delete(k);
    }
    for (const [k, v] of streamCache) {
        if ((v.expiresAt && now >= v.expiresAt) || now - v.timestamp >= STREAM_CACHE_TTL) {
            streamCache.delete(k);
        }
    }
}, 10 * 60 * 1000).unref();

class YouTube {
    // Build base yt-dlp options (without cookies – those are added per-invocation)
    static getYtDlpOptions(extraOptions = {}) {
        const baseOptions = {
            noCheckCertificates: true,
            noWarnings: true,
            // Optimization flags
            noPlaylist: true,
            quiet: true,
            noCheckFormats: true,
            socketTimeout: 10,
            concurrentFragments: 8,
            bufferSize: '16M',
            httpChunkSize: '10M',
            ...extraOptions
        };

        // Optional extractor args override from env (otherwise let yt-dlp + bgutil PO Token plugin choose optimal clients)
        if (!baseOptions.extractorArgs && process.env.YT_EXTRACTOR_ARGS) {
            baseOptions.extractorArgs = process.env.YT_EXTRACTOR_ARGS;
        }

        // Optional proxy (e.g. residential/SOCKS5 proxy to avoid datacenter IP bot checks completely)
        if (config.ytdl.proxy) {
            baseOptions.proxy = config.ytdl.proxy;
        }

        // Browser cookie mode (no file needed)
        if (config.ytdl.cookiesFromBrowser) {
            baseOptions.cookiesFromBrowser = config.ytdl.cookiesFromBrowser;
        }

        return baseOptions;
    }

    static _isAuthOrBotError(err) {
        const msg = `${err?.stderr || ''} ${err?.message || ''}`;
        return /Sign in to confirm|cookies are no longer valid|LOGIN_REQUIRED|confirm you.?re not a bot/i.test(msg);
    }

    /**
     * Run a yt-dlp call with an isolated cookie copy.
     * Supports automatic rotation across cookie pool and cookie-less fallback with PO Token.
     */
    static async runYtDlp(urlOrQuery, extraOptions = {}) {
        // If a proxy is configured and no cookies are needed, try without cookies first
        const allCookies = CookieManager.getAllCookiePaths();
        const triedPaths = new Set();
        const maxCookieAttempts = Math.min(allCookies.length, 3);
        let lastErr = null;

        for (let attempt = 0; attempt < maxCookieAttempts; attempt++) {
            const opts = this.getYtDlpOptions(extraOptions);
            const cookieHandle = CookieManager.createIsolatedCopy(triedPaths);
            if (!cookieHandle) break;

            triedPaths.add(cookieHandle.sourcePath);
            opts.cookies = cookieHandle.copyPath;

            try {
                const result = await youtubedl(urlOrQuery, opts);
                CookieManager.releaseCopy(cookieHandle, true);
                return result;
            } catch (err) {
                lastErr = err;
                const authErr = this._isAuthOrBotError(err);
                // Do not sync back corrupted/rejected cookies
                CookieManager.releaseCopy(cookieHandle, !authErr);
                if (authErr) {
                    CookieManager.markUnhealthy(cookieHandle.sourcePath);
                    continue; // Try next cookie file in pool, or fall back to cookie-less below
                }
                throw err;
            }
        }

        // Fallback: try cookie-less (works for many videos with bgutil PO Token or when proxy is set)
        try {
            const opts = this.getYtDlpOptions(extraOptions);
            return await youtubedl(urlOrQuery, opts);
        } catch (fallbackErr) {
            throw lastErr || fallbackErr;
        }
    }

    /**
     * Run yt-dlp.exec() (for subprocess/piped streams) with an isolated cookie copy.
     * Returns { subprocess, cookieCopy } – copy is cleaned up automatically when subprocess ends.
     */
    static runYtDlpExec(url, extraOptions = {}, execOpts = {}) {
        const opts = this.getYtDlpOptions(extraOptions);
        const cookieHandle = CookieManager.createIsolatedCopy();
        if (cookieHandle) {
            opts.cookies = cookieHandle.copyPath;
        }
        const subprocess = youtubedl.exec(url, opts, execOpts);
        // Auto-release the cookie copy when subprocess finishes
        subprocess.then(() => {
            CookieManager.releaseCopy(cookieHandle, true);
        }).catch(() => {
            CookieManager.releaseCopy(cookieHandle, false);
        });
        return { subprocess, cookieCopy: cookieHandle };
    }

    static getCookieHeader() {
        try {
            const defaultCookies = path.resolve(__dirname, '..', 'cookies.txt');
            const targetCookies = config.ytdl.cookiesFile || (fs.existsSync(defaultCookies) ? defaultCookies : null);
            if (!targetCookies) return null;
            
            const cookiesPath = path.isAbsolute(targetCookies)
                ? targetCookies
                : path.resolve(__dirname, '..', targetCookies);

            if (!fs.existsSync(cookiesPath)) return null;

            const content = fs.readFileSync(cookiesPath, 'utf8');
            const lines = content.split('\n');
            const cookiePairs = [];

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;

                const parts = trimmed.split('\t');
                if (parts.length >= 7) {
                    const name = parts[5];
                    const value = parts[6];
                    cookiePairs.push(`${name}=${value}`);
                }
            }

            return cookiePairs.length > 0 ? cookiePairs.join('; ') : null;
        } catch (error) {
            console.error('Error parsing cookies.txt:', error.message);
            return null;
        }
    }

    static async scrapeSearch(query, limit = 1, guildId = null) {
        try {
            const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`;
            
            // Never send account cookies on public HTML search scraping —
            // doing so without browser session rotation causes Google to revoke cookies!
            const headers = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept-Language': 'en-US,en;q=0.9'
            };

            const response = await ytAxios.get(url, {
                headers,
                timeout: 7000
            });

            const html = response.data;
            const regex = /var ytInitialData = ({.*?});<\/script>/s;
            const match = html.match(regex);

            if (!match) {
                return [];
            }

            const data = JSON.parse(match[1]);
            const contents = data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents;

            if (!contents || contents.length === 0) {
                return [];
            }

            const tracks = [];
            const unknownTitle = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_title') : 'Unknown Title';
            const unknownArtist = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_artist') : 'Unknown Artist';

            for (const item of contents) {
                if (tracks.length >= limit) break;

                const video = item.videoRenderer;
                if (!video) continue;

                const videoId = video.videoId;
                const title = video.title?.runs?.[0]?.text || unknownTitle;
                const artist = video.ownerText?.runs?.[0]?.text || unknownArtist;
                const durationText = video.lengthText?.simpleText;
                if (!durationText) continue; // Skip live streams/upcoming streams

                const thumbnail = video.thumbnail?.thumbnails?.[video.thumbnail.thumbnails.length - 1]?.url || video.thumbnail?.thumbnails?.[0]?.url;

                let duration = 0;
                const parts = durationText.split(':').reverse();
                for (let i = 0; i < parts.length; i++) {
                    duration += parseInt(parts[i]) * Math.pow(60, i);
                }

                if (videoId) {
                    tracks.push({
                        title,
                        artist,
                        url: `https://www.youtube.com/watch?v=${videoId}`,
                        duration,
                        thumbnail,
                        thumbnails: video.thumbnail?.thumbnails || [],
                        platform: 'youtube',
                        type: 'track',
                        id: videoId,
                        views: video.viewCountText?.simpleText || '0 views',
                        uploadDate: video.publishedTimeText?.simpleText || 'Unknown date',
                        description: video.detailedMetadataSnippets?.[0]?.snippetText?.runs?.[0]?.text || '',
                        streamInfo: null
                    });
                }
            }

            return tracks;
        } catch (error) {
            console.error('High-speed YouTube search scraper error:', error.message);
            return [];
        }
    }

    static parseDurationText(durationText) {
        if (typeof durationText !== 'string' || !/^\d+:\d{2}(:\d{2})?$/.test(durationText.trim())) {
            return 0;
        }
        const parts = durationText.trim().split(':').reverse();
        let duration = 0;
        for (let i = 0; i < parts.length; i++) {
            duration += parseInt(parts[i], 10) * Math.pow(60, i);
        }
        return Number.isFinite(duration) ? duration : 0;
    }

    /**
     * Primary music search using YouTube Music InnerTube API (WEB_REMIX).
     * Returns clean official songs (artist, album, duration, square art) without MV intros.
     * Falls back cleanly to regular YouTube search when no songs match or on rate-limit.
     */
    static async searchYouTubeMusic(query, limit = 1, guildId = null) {
        try {
            if (this._ytMusicBackoffUntil && Date.now() < this._ytMusicBackoffUntil) {
                return [];
            }

            const response = await axios.post(
                'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
                {
                    context: {
                        client: {
                            clientName: 'WEB_REMIX',
                            clientVersion: '1.20250101.01.00',
                            hl: 'en',
                            gl: 'US'
                        }
                    },
                    query,
                    // YouTube Music "Songs" tab filter
                    params: 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV'
                },
                {
                    headers: {
                        'Content-Type': 'application/json',
                        'Origin': 'https://music.youtube.com',
                        'Referer': 'https://music.youtube.com/',
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                    },
                    timeout: 5000,
                    maxRedirects: 2,
                    validateStatus: (status) => status >= 200 && status < 500
                }
            );

            if (response.status === 403 || response.status === 429) {
                this._ytMusicBackoffUntil = Date.now() + 5 * 60 * 1000;
                return [];
            }
            if (response.status !== 200 || !response.data) {
                return [];
            }

            const tabs = response.data?.contents?.tabbedSearchResultsRenderer?.tabs || [];
            const sections = tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
            const tracks = [];
            const unknownTitle = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_title') : 'Unknown Title';
            const unknownArtist = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_artist') : 'Unknown Artist';

            for (const section of sections) {
                const shelf = section?.musicShelfRenderer;
                if (!shelf || !Array.isArray(shelf.contents)) continue;

                for (const item of shelf.contents) {
                    if (tracks.length >= limit) break;
                    const renderer = item?.musicResponsiveListItemRenderer;
                    if (!renderer) continue;

                    const videoId =
                        renderer.playlistItemData?.videoId ||
                        renderer.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
                    if (!videoId || !/^[\w-]{11}$/.test(videoId)) continue;

                    const flexCols = renderer.flexColumns || [];
                    const titleRuns = flexCols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
                    const title = titleRuns.map(r => r.text).join('').trim() || unknownTitle;

                    const subRuns = flexCols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
                    const subParts = subRuns
                        .map(r => r.text)
                        .join('')
                        .split('•')
                        .map(s => s.trim())
                        .filter(Boolean);

                    // Extract duration from the last matching mm:ss / hh:mm:ss segment
                    let duration = 0;
                    for (let i = subParts.length - 1; i >= 0; i--) {
                        const parsed = this.parseDurationText(subParts[i]);
                        if (parsed > 0) {
                            duration = parsed;
                            subParts.splice(i, 1);
                            break;
                        }
                    }
                    if (!duration || duration <= 0) continue; // Skip live/unavailable items

                    // Filter out generic type labels like "Song" / "Video"
                    const metaParts = subParts.filter(p => !/^(song|video|single|ep|album)$/i.test(p));
                    const artist = metaParts[0] || unknownArtist;
                    const album = metaParts.length >= 2 ? metaParts[1] : null;

                    const rawThumbs = renderer.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
                    let thumbnail = rawThumbs[rawThumbs.length - 1]?.url || null;
                    if (thumbnail && thumbnail.includes('googleusercontent.com')) {
                        thumbnail = thumbnail.replace(/=w\d+-h\d+[^&\s]*/i, '=w544-h544-l90-rj');
                    }

                    tracks.push({
                        title,
                        artist,
                        album,
                        url: `https://www.youtube.com/watch?v=${videoId}`,
                        duration,
                        thumbnail,
                        thumbnails: rawThumbs,
                        platform: 'youtube',
                        source: 'youtube_music',
                        type: 'track',
                        id: videoId,
                        views: '0 views',
                        uploadDate: 'Unknown date',
                        description: '',
                        streamInfo: null
                    });
                }

                if (tracks.length >= limit) break;
            }

            return tracks;
        } catch (error) {
            console.log(`⚠️ YouTube Music search failed, falling back to YouTube: ${error?.message || error}`);
            return [];
        }
    }

    static async search(query, limit = 1, guildId = null) {
        try {
            // Check cache
            const cacheKey = `${limit}:${query}`;
            if (searchCache.has(cacheKey)) {
                const cached = searchCache.get(cacheKey);
                if (Date.now() - cached.timestamp < CACHE_TTL) {
                    return cached.data;
                }
                searchCache.delete(cacheKey);
            }

            // If it's already a YouTube URL, get info directly
            if (this.isYouTubeURL(query)) {
                const info = await this.getInfo(query, guildId);
                return info ? [info] : [];
            }

            // 1. Try YouTube Music InnerTube API first (official songs, clean artist/album metadata)
            try {
                const ytmTracks = await this.searchYouTubeMusic(query, limit, guildId);
                if (ytmTracks && ytmTracks.length > 0) {
                    setBoundedCache(searchCache, cacheKey, ytmTracks);
                    return ytmTracks;
                }
            } catch (ytmError) {
                console.log('⚠️ YouTube Music search failed, falling back to YouTube:', ytmError.message);
            }

            // 2. Fallback: ultra-fast YouTube HTTP scraper (under 500ms)
            try {
                const tracks = await this.scrapeSearch(query, limit, guildId);
                if (tracks && tracks.length > 0) {
                    setBoundedCache(searchCache, cacheKey, tracks);
                    return tracks;
                }
            } catch (scrapeError) {
                console.error('⚠️ High-speed YouTube scraper failed, falling back to yt-dlp:', scrapeError.message);
            }

            // Fallback to yt-dlp search if scraper failed
            const searchQuery = `ytsearch${limit}:${query}`;

            const searchOptions = {
                dumpSingleJson: true,
                flatPlaylist: limit > 1,
                playlistEnd: limit,
                noPlaylist: true
            };

            const results = await this.runYtDlp(searchQuery, searchOptions);

            if (!results || !results.entries || results.entries.length === 0) {
                return [];
            }

            const tracks = [];

            for (const item of results.entries) {
                if (tracks.length >= limit) break;

                try {
                    // Skip live streams or upcoming videos
                    if (item.is_live || item.live_status === 'is_live' || !item.duration || item.duration === 0) {
                        continue;
                    }

                    const unknownTitle = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_title') : 'Unknown Title';
                    const unknownArtist = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_artist') : 'Unknown Artist';

                    const track = {
                        title: item.title || item.fulltitle || unknownTitle,
                        artist: item.uploader || item.channel || unknownArtist,
                        url: item.webpage_url || item.url || (item.id ? `https://www.youtube.com/watch?v=${item.id}` : null),
                        duration: item.duration || 0,
                        thumbnail: item.thumbnail || (item.thumbnails && item.thumbnails.length > 0 ? item.thumbnails[item.thumbnails.length - 1].url : null),
                        thumbnails: item.thumbnails || [],
                        platform: 'youtube',
                        type: 'track',
                        id: item.id,
                        views: item.view_count,
                        uploadDate: item.upload_date,
                        description: item.description,
                        streamInfo: (limit === 1 && item.url && item.url !== item.webpage_url) ? {
                            url: item.url,
                            type: item.acodec && item.acodec.includes('opus') ? 'opus' : 'arbitrary',
                            duration: item.duration || 0,
                            bitrate: item.abr || item.tbr || 0,
                            format: item.format,
                            httpHeaders: item.http_headers || {}
                        } : null
                    };

                    if (limit === 1 && (!track.duration || track.duration === 0)) {
                        const detailedInfo = await this.getInfo(track.url, guildId);
                        if (detailedInfo && detailedInfo.duration) {
                            track.duration = detailedInfo.duration;
                        }
                    }

                    tracks.push(track);
                } catch (error) {
                    continue;
                }
            }

            // Save to cache
            if (tracks.length > 0) {
                setBoundedCache(searchCache, cacheKey, tracks);
            }

            return tracks;
        } catch (error) {
            console.error('YouTube Search Error:', error?.message || error);
            // Last resort: retry scrapeSearch without cookies if yt-dlp errored
            try {
                const fallbackTracks = await this.scrapeSearch(query, limit, guildId, false);
                if (fallbackTracks && fallbackTracks.length > 0) {
                    return fallbackTracks;
                }
            } catch (_) {}
            return [];
        }
    }

    static async getInfo(url, guildId = null) {
        try {
            // Check cache
            if (infoCache.has(url)) {
                const cached = infoCache.get(url);
                if (Date.now() - cached.timestamp < CACHE_TTL) {
                    return cached.data;
                }
                infoCache.delete(url);
            }

            const videoId = this.extractVideoId(url);

            // 1. Try yt-dlp first (include audio format so streamInfo is extracted in the same single call!)
            let info = null;
            try {
                info = await this.runYtDlp(url, {
                    dumpSingleJson: true,
                    format: config.ytdl.format || '251/250/249/bestaudio[acodec=opus]/bestaudio/ba',
                    preferFreeFormats: true,
                    skipDownload: true
                });
            } catch (ytdlErr) {
                // yt-dlp failed, will use HTTP scraper fallback below
            }

            const unknownTitle = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_title') : 'Unknown Title';
            const unknownArtist = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_artist') : 'Unknown Artist';

            if (info && (info.title || info.id)) {
                const baseStreamUrl = info.url || null;
                const extractedStreamInfo = baseStreamUrl ? {
                    url: baseStreamUrl,
                    rawUrl: baseStreamUrl,
                    type: info.acodec && info.acodec.includes('opus') ? 'opus' : 'arbitrary',
                    duration: info.duration || 0,
                    bitrate: info.abr || info.tbr || 0,
                    canSeek: /googlevideo\.com/i.test(baseStreamUrl),
                    format: info.format,
                    httpHeaders: info.http_headers || {}
                } : null;

                const canonicalUrl = info.webpage_url || url;
                const track = {
                    title: info.title || unknownTitle,
                    artist: info.uploader || info.channel || unknownArtist,
                    url: canonicalUrl,
                    duration: info.duration || 0,
                    thumbnail: info.thumbnail || (info.thumbnails && info.thumbnails.length > 0 ? info.thumbnails[info.thumbnails.length - 1].url : null),
                    thumbnails: info.thumbnails || [],
                    platform: 'youtube',
                    type: 'track',
                    id: info.id || videoId,
                    views: info.view_count,
                    uploadDate: info.upload_date,
                    description: info.description ? String(info.description).slice(0, 300) : '',
                    streamInfo: extractedStreamInfo
                };

                setBoundedCache(infoCache, url, track);
                if (extractedStreamInfo) {
                    const exp = getStreamCacheExpiry(baseStreamUrl);
                    setBoundedCache(streamCache, url, extractedStreamInfo, exp);
                    if (canonicalUrl !== url) {
                        setBoundedCache(streamCache, canonicalUrl, extractedStreamInfo, exp);
                    }
                }
                return track;
            }

            // 2. Scraper fallback using search for video ID
            if (videoId) {
                const scrapeResults = await this.scrapeSearch(videoId, 1, guildId);
                const found = scrapeResults.find(t => t.id === videoId) || scrapeResults[0];
                if (found) {
                    setBoundedCache(infoCache, url, found);
                    return found;
                }

                // 3. oEmbed fallback
                try {
                    const oembedRes = await ytAxios.get(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, { timeout: 4000 });
                    if (oembedRes.data && oembedRes.data.title) {
                        const track = {
                            title: oembedRes.data.title || unknownTitle,
                            artist: oembedRes.data.author_name || unknownArtist,
                            url: url,
                            duration: 0,
                            thumbnail: oembedRes.data.thumbnail_url || this.createThumbnailUrl(videoId),
                            thumbnails: [],
                            platform: 'youtube',
                            type: 'track',
                            id: videoId,
                            views: '0 views',
                            uploadDate: 'Unknown date',
                            description: '',
                            streamInfo: null
                        };
                        infoCache.set(url, { data: track, timestamp: Date.now() });
                        return track;
                    }
                } catch (_) {}
            }

            return null;
        } catch (error) {
            return null;
        }
    }

    static _buildStreamResult(baseInfo, url, startSeconds = 0, returnStream = false) {
        const baseUrl = baseInfo.rawUrl || baseInfo.url;
        const canSeek = /googlevideo\.com/i.test(baseUrl);
        let finalUrl = baseUrl;

        const seekSeconds = Math.max(0, Number(startSeconds) || 0);
        if (seekSeconds > 0 && canSeek) {
            const startMs = Math.floor(seekSeconds * 1000);
            const separator = baseUrl.includes('?') ? '&' : '?';
            finalUrl = `${baseUrl}${separator}begin=${startMs}`;
        }

        const result = {
            ...baseInfo,
            url: finalUrl,
            rawUrl: baseUrl,
            canSeek,
        };

        if (returnStream) {
            const { subprocess } = this.runYtDlpExec(url, {
                output: '-',
                format: config.ytdl.format || 'bestaudio/best',
            }, { stdio: ['ignore', 'pipe', 'ignore'] });
            subprocess.catch(() => {});
            result.stream = subprocess.stdout;
            result.subprocess = subprocess;
        }

        return result;
    }

    static async _fetchBaseStreamInfo(url, guildId = null) {
        // Deduplicate concurrent yt-dlp invocations for the same URL
        if (inFlightStreams.has(url)) {
            return await inFlightStreams.get(url);
        }

        const promise = (async () => {
            const audioFormat = config.ytdl.format || '251/250/249/bestaudio[acodec=opus]/bestaudio/ba';
            let baseInfo = null;

            // Fast path: lightweight --print avoids serializing 1MB+ of full video JSON
            try {
                const rawOut = await this.runYtDlp(url, {
                    format: audioFormat,
                    skipDownload: true,
                    print: '%(url)s\n%(duration)s\n%(acodec)s\n%(abr)s\n%(format)s',
                });
                if (typeof rawOut === 'string' && rawOut.trim().startsWith('http')) {
                    const lines = rawOut.trim().split('\n');
                    const streamUrl = lines[0]?.trim();
                    if (streamUrl && streamUrl.startsWith('http')) {
                        const dur = parseFloat(lines[1]);
                        const acodec = (lines[2] || '').trim();
                        const abr = parseFloat(lines[3]);
                        const fmt = (lines[4] || '').trim();
                        baseInfo = {
                            url: streamUrl,
                            rawUrl: streamUrl,
                            type: acodec.includes('opus') ? 'opus' : 'arbitrary',
                            duration: Number.isFinite(dur) ? dur : 0,
                            bitrate: Number.isFinite(abr) ? abr : 0,
                            canSeek: /googlevideo\.com/i.test(streamUrl),
                            format: fmt || 'opus',
                            httpHeaders: {}
                        };
                    }
                }
            } catch (_) {
                // Fall back to dumpSingleJson below
            }

            if (!baseInfo) {
                const info = await this.runYtDlp(url, {
                    dumpSingleJson: true,
                    format: audioFormat,
                    skipDownload: true,
                });

                if (!info || !info.url) {
                    const errorMsg = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.no_stream_url') : 'No stream URL found';
                    throw new Error(errorMsg);
                }

                baseInfo = {
                    url: info.url,
                    rawUrl: info.url,
                    type: info.acodec && info.acodec.includes('opus') ? 'opus' : 'arbitrary',
                    duration: info.duration || 0,
                    bitrate: info.abr || info.tbr || 0,
                    canSeek: /googlevideo\.com/i.test(info.url),
                    format: info.format,
                    httpHeaders: info.http_headers || {}
                };
            }

            setBoundedCache(streamCache, url, baseInfo, getStreamCacheExpiry(baseInfo.rawUrl));
            return baseInfo;
        })();

        inFlightStreams.set(url, promise);
        try {
            return await promise;
        } finally {
            inFlightStreams.delete(url);
        }
    }

    static async getStream(url, guildId = null, startSeconds = 0, returnStream = false) {
        try {
            if (!url) {
                const errorMsg = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.url_required') : 'URL is required';
                throw new Error(errorMsg);
            }

            // Instant cache hit (<1ms) if stream URL is still valid
            const cached = getCachedStream(url);
            if (cached) {
                return this._buildStreamResult(cached, url, startSeconds, returnStream);
            }

            const baseInfo = await this._fetchBaseStreamInfo(url, guildId);
            return this._buildStreamResult(baseInfo, url, startSeconds, returnStream);
        } catch (error) {
            throw error;
        }
    }

    static async getPlaylist(url, guildId = null) {
        try {
            const info = await this.runYtDlp(url, {
                dumpSingleJson: true,
                flatPlaylist: true,
            });

            if (!info) {
                const errorMsg = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.no_playlist_info') : 'No playlist info found';
                throw new Error(errorMsg);
            }

            if (!info.entries || info.entries.length === 0) {
                const errorMsg = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.no_playlist_entries') : 'No playlist entries found';
                throw new Error(errorMsg);
            }

            const unknownTitle = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_title') : 'Unknown Title';
            const unknownArtist = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_artist') : 'Unknown Artist';

            const tracks = [];
            for (const entry of info.entries.slice(0, config.bot.maxPlaylistSize)) {
                if (entry && (entry.id || entry.url)) {
                    try {
                        const track = {
                            title: entry.title || entry.fulltitle || unknownTitle,
                            artist: entry.uploader || entry.channel || entry.uploader_id || unknownArtist,
                            url: entry.webpage_url || entry.url || (entry.id ? `https://www.youtube.com/watch?v=${entry.id}` : null),
                            duration: entry.duration || 0,
                            thumbnail: entry.thumbnail || (entry.thumbnails && entry.thumbnails.length > 0 ? entry.thumbnails[entry.thumbnails.length - 1].url : null),
                            thumbnails: entry.thumbnails || [],
                            platform: 'youtube',
                            type: 'track',
                            id: entry.id,
                        };

                        if (track.url) {
                            tracks.push(track);
                        }
                    } catch (entryError) {
                        continue;
                    }
                }
            }

            if (tracks.length === 0) {
                const errorMsg = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.no_valid_tracks') : 'No valid tracks found in playlist';
                throw new Error(errorMsg);
            }

            const unknownPlaylist = guildId ? await LanguageManager.getTranslation(guildId, 'youtube.unknown_playlist') : 'Unknown Playlist';

            return {
                title: info.title || unknownPlaylist,
                tracks: tracks,
                totalTracks: info.playlist_count || tracks.length,
                url: url,
                platform: 'youtube',
                type: 'playlist',
            };
        } catch (error) {
            return null;
        }
    }

    static isYouTubeURL(url) {
        const patterns = [
            /^https?:\/\/(www\.|music\.|m\.)?(youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/playlist\?list=)/,
            /^https?:\/\/(www\.|music\.|m\.)?youtube\.com\/embed\/[a-zA-Z0-9_-]+/,
            /^https?:\/\/(www\.|music\.|m\.)?youtube\.com\/v\/[a-zA-Z0-9_-]+/,
        ];
        return patterns.some(pattern => pattern.test(url));
    }

    static isPlaylist(url) {
        return url.includes('list=') &&
            (url.includes('youtube.com/playlist') ||
                url.includes('youtube.com/watch') ||
                url.includes('youtu.be'));
    }

    static parseDuration(durationString) {
        if (!durationString) return 0;
        const parts = durationString.split(':').reverse();
        let seconds = 0;
        for (let i = 0; i < parts.length; i++) {
            seconds += parseInt(parts[i]) * Math.pow(60, i);
        }
        return seconds;
    }

    static formatDuration(seconds) {
        if (!seconds || seconds === 0) return '0:00';
        const totalSeconds = Math.floor(Number(seconds) || 0);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const remainingSeconds = totalSeconds % 60;
        if (hours > 0) {
            return `${hours}:${minutes.toString().padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}`;
        } else {
            return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
        }
    }

    static async getRelatedVideos(videoId, limit = 5) {
        return [];
    }

    static extractVideoId(url) {
        const patterns = [
            /(?:youtube\.com\/watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]+)/,
            /youtube\.com\/embed\/([a-zA-Z0-9_-]+)/,
            /youtube\.com\/v\/([a-zA-Z0-9_-]+)/,
        ];
        for (const pattern of patterns) {
            const match = url.match(pattern);
            if (match) return match[1];
        }
        return null;
    }

    static extractPlaylistId(url) {
        const match = url.match(/[&?]list=([a-zA-Z0-9_-]+)/);
        return match ? match[1] : null;
    }

    static createThumbnailUrl(videoId, quality = 'maxresdefault') {
        return `https://img.youtube.com/vi/${videoId}/${quality}.jpg`;
    }

    static createVideoUrl(videoId) {
        return `https://www.youtube.com/watch?v=${videoId}`;
    }

    static async validateUrl(url) {
        try {
            if (!this.isYouTubeURL(url)) return false;
            const info = await this.runYtDlp(url, {
                dumpSingleJson: true,
                skipDownload: true,
            });
            return !!info && !!info.title;
        } catch (error) {
            return false;
        }
    }
}

module.exports = YouTube;