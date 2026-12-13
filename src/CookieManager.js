const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');

// Directory for per-invocation cookie copies
const COOKIE_WORK_DIR = path.join(__dirname, '..', '.cookie_work');

// Ensure work directory exists
if (!fs.existsSync(COOKIE_WORK_DIR)) {
    fs.mkdirSync(COOKIE_WORK_DIR, { recursive: true });
}

// Monotonic generation counter per cookie file to prevent concurrent write-back races
const fileGenerations = new Map();
// Temporary cooldown for cookie files that returned auth/bot errors (sourcePath -> timestamp)
const unhealthyUntil = new Map();
// Round-robin index for cookie pool
let poolIndex = 0;

class CookieManager {
    /**
     * Returns the master cookies.txt path (the one the user maintains).
     */
    static getMasterCookiePath() {
        if (config.ytdl.cookiesFromBrowser) return null; // browser mode, no file

        const defaultCookies = path.resolve(__dirname, '..', 'cookies.txt');
        const target = config.ytdl.cookiesFile || (fs.existsSync(defaultCookies) ? defaultCookies : null);
        if (!target) return null;

        const resolved = path.isAbsolute(target)
            ? target
            : path.resolve(__dirname, '..', target);

        return fs.existsSync(resolved) ? resolved : null;
    }

    /**
     * Returns all available cookie files (supports optional cookies/ directory pool + master cookies.txt).
     */
    static getAllCookiePaths() {
        if (config.ytdl.cookiesFromBrowser) return [];

        const paths = [];
        const seen = new Set();

        // 1. Check optional cookies pool directory (e.g. ./cookies/*.txt)
        const dirSetting = config.ytdl.cookiesDir || './cookies';
        const resolvedDir = path.isAbsolute(dirSetting)
            ? dirSetting
            : path.resolve(__dirname, '..', dirSetting);

        if (fs.existsSync(resolvedDir) && fs.statSync(resolvedDir).isDirectory()) {
            try {
                const files = fs.readdirSync(resolvedDir)
                    .filter(f => f.endsWith('.txt'))
                    .sort();
                for (const file of files) {
                    const full = path.join(resolvedDir, file);
                    if (!seen.has(full)) {
                        seen.add(full);
                        paths.push(full);
                    }
                }
            } catch (_) {}
        }

        // 2. Include master cookies.txt
        const master = this.getMasterCookiePath();
        if (master && !seen.has(master)) {
            seen.add(master);
            paths.push(master);
        }

        return paths;
    }

    /**
     * Select the next healthy cookie file (round-robin across pool if multiple exist).
     */
    static selectCookiePath(excludePaths = new Set()) {
        const all = this.getAllCookiePaths();
        if (all.length === 0) return null;

        const now = Date.now();
        const candidates = all.filter(p => !excludePaths.has(p));
        if (candidates.length === 0) return null;

        // Prefer healthy files not in cooldown
        const healthy = candidates.filter(p => (unhealthyUntil.get(p) || 0) <= now);
        const list = healthy.length > 0 ? healthy : candidates;

        const chosen = list[poolIndex % list.length];
        poolIndex = (poolIndex + 1) % 1000000;
        return chosen;
    }

    /**
     * Mark a cookie file as temporarily unhealthy (e.g. rotated/expired/bot-flagged).
     */
    static markUnhealthy(sourcePath, cooldownMs = 10 * 60 * 1000) {
        if (!sourcePath) return;
        unhealthyUntil.set(sourcePath, Date.now() + cooldownMs);
    }

    /**
     * Creates an isolated copy of a cookie file for a single yt-dlp invocation.
     * Prevents concurrent yt-dlp processes from corrupting the same file and tracks
     * a generation counter so stale copies never overwrite newer rotated cookies.
     *
     * Returns { copyPath, sourcePath, generation } or null if no cookies are available.
     */
    static createIsolatedCopy(excludePaths = new Set()) {
        const sourcePath = this.selectCookiePath(excludePaths);
        if (!sourcePath) return null;

        try {
            const content = fs.readFileSync(sourcePath, 'utf8');
            if (!content || content.trim().length === 0) return null;

            const generation = fileGenerations.get(sourcePath) || 0;
            const id = crypto.randomBytes(6).toString('hex');
            const copyPath = path.join(COOKIE_WORK_DIR, `cookies_${id}.txt`);
            fs.writeFileSync(copyPath, content, 'utf8');
            return { copyPath, sourcePath, generation };
        } catch (err) {
            console.error('⚠️ CookieManager: failed to create isolated copy:', err.message);
            return null;
        }
    }

    /**
     * After a yt-dlp invocation finishes, safely sync any rotated cookies back
     * to the source file ONLY if no other concurrent process has already updated it,
     * then delete the temporary copy.
     */
    static releaseCopy(handle, syncBack = true) {
        if (!handle) return;

        // Support both handle object and legacy string path
        const copyPath = typeof handle === 'string' ? handle : handle.copyPath;
        const sourcePath = typeof handle === 'string' ? this.getMasterCookiePath() : handle.sourcePath;
        const generation = typeof handle === 'string' ? null : handle.generation;

        if (!copyPath) return;

        try {
            if (!fs.existsSync(copyPath)) return;

            if (syncBack && sourcePath && fs.existsSync(sourcePath)) {
                const currentGen = fileGenerations.get(sourcePath) || 0;

                // Only sync back if no other process rotated the file while we were running
                if (generation === null || currentGen === generation) {
                    const copyContent = fs.readFileSync(copyPath, 'utf8');
                    const sourceContent = fs.readFileSync(sourcePath, 'utf8');

                    if (copyContent !== sourceContent && copyContent.trim().length > 0) {
                        const copyCookies = this._parseCookieFile(copyContent);
                        const sourceCookies = this._parseCookieFile(sourceContent);

                        const rotatingNames = new Set([
                            'SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC',
                            '__Secure-1PSIDTS', '__Secure-3PSIDTS',
                            'SID', '__Secure-1PSID', '__Secure-3PSID',
                            'HSID', 'SSID', 'APISID', 'SAPISID',
                            '__Secure-1PAPISID', '__Secure-3PAPISID'
                        ]);

                        let updated = false;
                        for (const name of rotatingNames) {
                            const copyVal = copyCookies.get(name);
                            const sourceVal = sourceCookies.get(name);
                            if (copyVal && copyVal !== sourceVal) {
                                sourceCookies.set(name, copyVal);
                                updated = true;
                            }
                        }

                        if (updated) {
                            const newContent = this._rebuildCookieFile(sourceContent, sourceCookies);
                            fs.writeFileSync(sourcePath, newContent, 'utf8');
                            fileGenerations.set(sourcePath, currentGen + 1);
                        }
                    }
                }
            }

            fs.unlinkSync(copyPath);
        } catch (err) {
            try { fs.unlinkSync(copyPath); } catch (_) {}
            console.error('⚠️ CookieManager: releaseCopy error:', err.message);
        }
    }

    /**
     * Parse a Netscape cookie file into a Map of name -> value.
     */
    static _parseCookieFile(content) {
        const cookies = new Map();
        for (const line of content.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const parts = trimmed.split('\t');
            if (parts.length >= 7) {
                cookies.set(parts[5], parts[6]);
            }
        }
        return cookies;
    }

    /**
     * Rebuild a cookie file from original content with updated values.
     */
    static _rebuildCookieFile(originalContent, updatedCookies) {
        const lines = originalContent.split('\n');
        const result = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) {
                result.push(line);
                continue;
            }
            const parts = trimmed.split('\t');
            if (parts.length >= 7) {
                const name = parts[5];
                const newVal = updatedCookies.get(name);
                if (newVal !== undefined) {
                    parts[6] = newVal;
                }
                result.push(parts.join('\t'));
            } else {
                result.push(line);
            }
        }
        return result.join('\n');
    }

    /**
     * Checks whether the master cookies.txt is likely still valid.
     * Returns { valid: boolean, reason: string }
     */
    static checkValidity() {
        const master = this.getMasterCookiePath();
        if (!master) return { valid: false, reason: 'No cookie file found' };

        try {
            const content = fs.readFileSync(master, 'utf8');
            const now = Math.floor(Date.now() / 1000);

            for (const line of content.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;
                const parts = trimmed.split('\t');
                if (parts.length >= 7) {
                    const expiry = parseInt(parts[4], 10);
                    const name = parts[5];
                    if ((name === 'SIDCC' || name === '__Secure-1PSIDCC') && expiry > 0 && expiry < now) {
                        return { valid: false, reason: `Cookie ${name} expired at ${new Date(expiry * 1000).toISOString()}` };
                    }
                }
            }

            return { valid: true, reason: 'Cookies appear valid' };
        } catch (err) {
            return { valid: false, reason: err.message };
        }
    }

    /**
     * Clean up old temporary cookie copies that may have been orphaned
     * (e.g., from a process crash).
     */
    static cleanupOrphans() {
        try {
            if (!fs.existsSync(COOKIE_WORK_DIR)) return;

            const files = fs.readdirSync(COOKIE_WORK_DIR);
            const now = Date.now();
            let cleaned = 0;

            for (const file of files) {
                if (!file.startsWith('cookies_') || !file.endsWith('.txt')) continue;
                const filepath = path.join(COOKIE_WORK_DIR, file);
                try {
                    const stat = fs.statSync(filepath);
                    if (now - stat.mtimeMs > 5 * 60 * 1000) {
                        fs.unlinkSync(filepath);
                        cleaned++;
                    }
                } catch (_) {}
            }

            if (cleaned > 0) {
                console.log(`🍪 CookieManager: cleaned up ${cleaned} orphaned cookie copies`);
            }
        } catch (err) {
            console.error('⚠️ CookieManager: cleanupOrphans error:', err.message);
        }
    }
}

// Clean up orphans on startup
CookieManager.cleanupOrphans();

module.exports = CookieManager;
