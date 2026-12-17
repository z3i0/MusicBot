const fs = require('fs');
const path = require('path');
const chalk = require('chalk');

const ICONS_DIR = path.join(__dirname, '..', 'assets', 'icons');

/**
 * Icon registry: logical key -> { name (Discord Application Emoji name), fallback (Unicode) }
 */
const ICON_DEFS = {
    play: { name: 'mb_play', fallback: '▶️' },
    pause: { name: 'mb_pause', fallback: '⏸️' },
    stop: { name: 'mb_stop', fallback: '⏹️' },
    skip: { name: 'mb_skip', fallback: '⏭️' },
    seek_back: { name: 'mb_seek_back', fallback: '⏪' },
    seek_forward: { name: 'mb_seek_forward', fallback: '⏩' },
    volume: { name: 'mb_volume', fallback: '🔊' },
    mute: { name: 'mb_mute', fallback: '🔇' },
    loop_off: { name: 'mb_loop_off', fallback: '➡️' },
    loop_queue: { name: 'mb_loop_queue', fallback: '🔁' },
    loop_track: { name: 'mb_loop_track', fallback: '🔂' },
    shuffle: { name: 'mb_shuffle', fallback: '🔀' },
    queue: { name: 'mb_queue', fallback: '📋' },
    autoplay: { name: 'mb_autoplay', fallback: '♾️' },
    lyrics: { name: 'mb_lyrics', fallback: '🎤' },
    live_lyrics: { name: 'mb_live_lyrics', fallback: '🎞️' },
    like: { name: 'mb_like', fallback: '❤️' },
    add: { name: 'mb_add', fallback: '➕' },
    music: { name: 'mb_music', fallback: '🎵' },
    youtube: { name: 'mb_youtube', fallback: '🔴' },
    spotify: { name: 'mb_spotify', fallback: '🟢' },
    soundcloud: { name: 'mb_soundcloud', fallback: '🟠' },
    link: { name: 'mb_link', fallback: '🔗' },
    user: { name: 'mb_user', fallback: '👤' },
    upnext: { name: 'mb_upnext', fallback: '🔜' },
    refresh: { name: 'mb_refresh', fallback: '🔄' },
    cancel: { name: 'mb_cancel', fallback: '❌' },
    check: { name: 'mb_check', fallback: '✅' },
    hourglass: { name: 'mb_hourglass', fallback: '⏳' },
};

// Shared in-memory PNG buffer cache across all bot instances in multi-bot mode
const iconBufferCache = new Map();

function loadIconBuffer(name) {
    if (iconBufferCache.has(name)) return iconBufferCache.get(name);
    const filePath = path.join(ICONS_DIR, `${name}.png`);
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    iconBufferCache.set(name, buf);
    return buf;
}

class EmojiManager {
    constructor(client) {
        this.client = client;
        this.emojis = new Map(); // logical key -> "<:mb_play:123456>"
        this.synced = false;
    }

    /**
     * Sync all local PNG icons to this bot's Discord Application Emojis.
     * Safe to run on every startup: only uploads missing icons.
     */
    async sync() {
        try {
            if (!this.client?.application) {
                await this.client?.application?.fetch?.();
            }
            const appEmojisManager = this.client?.application?.emojis;
            if (!appEmojisManager) {
                console.log(chalk.yellow(`⚠️ [${this.client?.config?.slug || 'bot'}] Application emojis API unavailable, using fallback emojis.`));
                return;
            }

            const existing = await appEmojisManager.fetch();
            const existingByName = new Map();
            for (const emoji of existing.values()) {
                existingByName.set(emoji.name, emoji);
            }

            let uploadedCount = 0;
            let loadedCount = 0;

            for (const [key, def] of Object.entries(ICON_DEFS)) {
                const found = existingByName.get(def.name);
                if (found) {
                    this.emojis.set(key, `<:${found.name}:${found.id}>`);
                    loadedCount++;
                    continue;
                }

                const buffer = loadIconBuffer(def.name);
                if (!buffer) continue;

                try {
                    const created = await appEmojisManager.create({
                        attachment: buffer,
                        name: def.name,
                    });
                    this.emojis.set(key, `<:${created.name}:${created.id}>`);
                    uploadedCount++;
                    // Gentle spacing to avoid rate limits during first-time sync
                    await new Promise((resolve) => setTimeout(resolve, 150));
                } catch (err) {
                    console.log(
                        chalk.yellow(`⚠️ [${this.client?.config?.slug || 'bot'}] Failed to upload icon "${def.name}": ${err.message}`)
                    );
                }
            }

            this.synced = true;
            const slug = this.client?.config?.slug || this.client?.user?.username || 'bot';
            if (uploadedCount > 0) {
                console.log(chalk.green(`✨ [${slug}] Synced custom icons: ${uploadedCount} uploaded, ${loadedCount} existing.`));
            } else if (loadedCount > 0) {
                console.log(chalk.green(`✨ [${slug}] Loaded ${loadedCount} custom application icons.`));
            }
        } catch (err) {
            console.log(
                chalk.yellow(`⚠️ [${this.client?.config?.slug || 'bot'}] EmojiManager sync failed (using fallbacks): ${err.message}`)
            );
        }
    }

    /**
     * Get formatted custom emoji string (<:name:id>) or fallback Unicode emoji.
     * Works in embed/text content, ButtonBuilder.setEmoji(), and SelectMenuOptionBuilder.setEmoji().
     */
    get(key, customFallback = null) {
        if (this.emojis.has(key)) {
            return this.emojis.get(key);
        }
        return ICON_DEFS[key]?.fallback ?? customFallback ?? '';
    }

    /**
     * Replace known Unicode emojis in a localized string with this bot's custom icons.
     */
    formatText(text) {
        if (!text || typeof text !== 'string' || !this.synced) return text;
        let result = text;
        for (const [key, def] of Object.entries(ICON_DEFS)) {
            if (!this.emojis.has(key)) continue;
            const custom = this.emojis.get(key);
            if (result.includes(def.fallback)) {
                result = result.split(def.fallback).join(custom);
            }
            // Also handle variation-selector-less variants (e.g. ▶ vs ▶️, ⏸ vs ⏸️, ⏹ vs ⏹️)
            const stripped = def.fallback.replace(/\uFE0F/g, '');
            if (stripped !== def.fallback && result.includes(stripped)) {
                result = result.split(stripped).join(custom);
            }
        }
        return result;
    }

    /**
     * Static helper for safe access from any file with a client reference.
     */
    static get(client, key, customFallback = null) {
        if (client?.emojiManager) {
            return client.emojiManager.get(key, customFallback);
        }
        return ICON_DEFS[key]?.fallback ?? customFallback ?? '';
    }

    static formatText(client, text) {
        if (client?.emojiManager) {
            return client.emojiManager.formatText(text);
        }
        return text;
    }
}

EmojiManager.ICON_DEFS = ICON_DEFS;

module.exports = EmojiManager;
