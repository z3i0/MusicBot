const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    BaseInteraction,
    ContainerBuilder,
    TextDisplayBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    ThumbnailBuilder,
    MediaGalleryBuilder,
    MediaGalleryItemBuilder,
    SectionBuilder,
    MessageFlags
} = require('discord.js');
const config = require('../config');
const LanguageManager = require('./LanguageManager');
const EmojiManager = require('./EmojiManager');

class MusicEmbedManager {
    constructor(client) {
        this.client = client;
        this.processingQueue = new Map();
    }

    async sequentialPreload(player, tracks, maxPreload = 2) {
        const subset = Array.isArray(tracks) ? tracks.slice(0, maxPreload) : [];
        for (const track of subset) {
            if (player.preloadedStreams.has(track.url) || player.preloadingQueue.includes(track.url)) continue;
            try {
                await player.preloadTrack(track);
                await new Promise(resolve => setTimeout(resolve, 100));
            } catch (err) {
                console.error(`❌ Preload error for ${track.title}:`, err.message);
            }
        }
    }

    async handleMusicData(guildId, trackData, member, interaction = null) {
        if (this.processingQueue.has(guildId)) {
            await this.processingQueue.get(guildId);
        }
        const processingPromise = this._processMusic(guildId, trackData, member, interaction);
        this.processingQueue.set(guildId, processingPromise);
        try {
            return await processingPromise;
        } finally {
            this.processingQueue.delete(guildId);
        }
    }

    async _processMusic(guildId, trackData, member, interaction) {
        const player = this.client.players.get(guildId);
        if (!player) return { success: false, message: 'No player found' };

        const wasPlayingBefore = player.currentTrack !== null;
        const isPlaylist = trackData.isPlaylist || false;
        const tracks = trackData.tracks;

        try {
            let firstTrackResult = null;
            const wasIdle = (!player.currentTrack && player.queue.length === 0);

            if (!tracks || tracks.length === 0) {
                return { success: false, message: 'No tracks found to process' };
            }

            for (let i = 0; i < tracks.length; i++) {
                const track = { ...tracks[i] };
                track.requestedBy = member;
                track.addedAt = Date.now();

                if (i === 0 && wasIdle) {
                    player.currentTrack = track;
                    try {
                        if (!player.connection) await player.connect();
                        await player.play();
                        try {
                            firstTrackResult = await this.createNewMusicEmbed(player, track, member, interaction);
                        } catch (embedErr) {
                            console.error('⚠️ Failed to send now playing embed:', embedErr?.message || embedErr);
                            firstTrackResult = { success: true, message: 'Now playing', isNewEmbed: false };
                        }
                    } catch (playError) {
                        console.error('Error in play process:', playError);
                        player.currentTrack = null;
                        player.queue.push(track);
                    }
                } else {
                    player.queue.push(track);
                }
            }

            // Preload only the next 2 queued tracks to keep transitions instant without saturating CPU/rate limits
            this.sequentialPreload(player, player.queue, 2).catch(err =>
                console.error('❌ Sequential preload error:', err.message)
            );

            if (firstTrackResult && tracks.length > 1) {
                await this.showPlaylistAdditionMessage(player, tracks, member, interaction, isPlaylist);
                await this.updateNowPlayingEmbed(player);
                return firstTrackResult;
            }

            if (wasPlayingBefore || (!firstTrackResult && tracks.length > 0)) {
                return await this.handleQueueAddition(player, tracks, member, interaction, isPlaylist);
            }

            return firstTrackResult || { success: true, message: 'Track processed successfully' };
        } catch (error) {
            return { success: false, message: 'Error processing music' };
        }
    }

    async showPlaylistAdditionMessage(player, tracks, member, interaction, isPlaylist) {
        const remainingTracks = tracks.slice(1);
        const messageText = await this.createQueueAdditionMessage(remainingTracks, member.guild.id, isPlaylist);
        try {
            if (interaction && typeof interaction.react === 'function') {
                // Legacy message-based command: react instead of sending a message
                await interaction.react('✅').catch(() => { });
                return;
            }

            const infoMessage = await player.textChannel.send({ content: messageText || `${this.icon('check')} Added to queue` });
            setTimeout(async () => {
                try { await infoMessage.delete(); } catch { }
            }, 10000);
        } catch (error) {
            console.error('Error sending playlist addition message:', error);
        }
    }

    async createNewMusicEmbed(player, track, member, interaction) {
        const hadLyricsBeforeSend = Boolean(player.hasLyrics && player.hasLyrics());
        const hadSyncedBeforeSend = Boolean(player.currentLyrics?.parsed);
        const thumbnailBeforeSend = track?.thumbnail || null;
        const buttons = await this.createControlButtons(player);
        const components = await this.buildNowPlayingComponents(player, track, member.guild.id, buttons);
        const payload = {
            flags: MessageFlags.IsComponentsV2,
            components
        };

        let message;
        if (interaction instanceof BaseInteraction) {
            try {
                if (interaction.deferred || interaction.replied) {
                    message = await interaction.editReply(payload);
                } else {
                    message = await interaction.reply({ ...payload, fetchReply: true });
                }
            } catch (err) {
                if (player.textChannel) {
                    message = await player.textChannel.send(payload).catch(() => null);
                }
            }
        } else if (interaction && typeof interaction.reply === 'function') {
            try {
                message = await interaction.reply({ ...payload, allowedMentions: { repliedUser: false } });
            } catch (err) {
                if (player.textChannel) {
                    message = await player.textChannel.send(payload).catch(() => null);
                }
            }
        } else if (player.textChannel) {
            message = await player.textChannel.send(payload).catch(() => null);
        }

        if (message && typeof message.edit !== 'function' && typeof message.fetch === 'function') {
            message = await message.fetch().catch(() => message);
        }

        player.nowPlayingMessage = message;
        player.requesterId = member.id;

        // If lyrics or official artwork finished loading while the embed was being sent, update immediately
        const hasLyricsNow = Boolean(player.hasLyrics && player.hasLyrics());
        const hasSyncedNow = Boolean(player.currentLyrics?.parsed);
        const thumbnailUpgraded = Boolean(track?.thumbnail && track.thumbnail !== thumbnailBeforeSend);
        if ((hasLyricsNow && !hadLyricsBeforeSend) || (hasSyncedNow && !hadSyncedBeforeSend) || thumbnailUpgraded) {
            await this.updateNowPlayingEmbed(player);
        }

        return { success: true, message: 'Now playing', isNewEmbed: true };
    }

    async handleQueueAddition(player, tracks, member, interaction, isPlaylist) {
        if (player.nowPlayingMessage && player.currentTrack) {
            await this.updateNowPlayingEmbed(player);
        }

        const messageText = await this.createQueueAdditionMessage(tracks, member.guild.id, isPlaylist);

        let infoMessage;
        if (interaction instanceof BaseInteraction) {
            if (interaction.deferred || interaction.replied) {
                // If it's a search interaction response, we might want to update the existing message
                // but usually interactions prefer a response.
                // For slash commands, we still use the text reply.
                infoMessage = await interaction.editReply({ content: messageText, components: [] });
            } else {
                infoMessage = await interaction.reply({ content: messageText, flags: [1 << 6] });
            }
        } else if (interaction && typeof interaction.react === 'function') {
            // Legacy message-based command: react instead of sending a message
            await interaction.react('✅').catch(() => { });
            return { success: true, message: 'Added to queue', isNewEmbed: false, reacted: true };
        } else if (interaction && typeof interaction.reply === 'function') {
            infoMessage = await interaction.reply({ content: messageText || `${this.icon('check')} Added to queue`, allowedMentions: { repliedUser: false } });
        } else {
            infoMessage = await player.textChannel.send({ content: messageText || `${this.icon('check')} Added to queue` });
        }

        if (infoMessage) {
            setTimeout(async () => {
                try { await infoMessage.delete(); } catch { }
            }, 10000);
        }

        return { success: true, message: 'Added to queue', isNewEmbed: false };
    }

    icon(key) {
        return EmojiManager.get(this.client, key);
    }

    formatIcons(text) {
        return EmojiManager.formatText(this.client, text);
    }

    formatDuration(seconds) {
        const total = Math.floor(Number(seconds) || 0);
        if (total <= 0) return null;
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        return `${m}:${String(s).padStart(2, '0')}`;
    }

    getAccentColor(player, track, isPlaybackEnded) {
        if (isPlaybackEnded) return 0x23A55A; // Emerald green
        if (player.paused) return 0xF0B232;   // Warm amber
        const platformColors = {
            youtube: 0xFF0033,
            spotify: 0x1DB954,
            soundcloud: 0xFF5500,
        };
        if (track?.platform && platformColors[track.platform]) {
            return platformColors[track.platform];
        }
        return parseInt((config.bot.embedColor || '#5865F2').replace('#', ''), 16);
    }

    /**
     * بناء Components V2 احترافي ومتكامل للـ Now Playing (كل العناصر والأزرار داخل Container موحد)
     */
    async buildNowPlayingComponents(player, track, guildId, actionRows = []) {
        const requester = track.requestedBy ? track.requestedBy.user || track.requestedBy : null;
        const platformEmoji = this.getPlatformEmoji(track.platform);
        const platformName = track.platform
            ? track.platform.charAt(0).toUpperCase() + track.platform.slice(1)
            : 'Unknown';

        const loopIcon = player.loop === 'track'
            ? this.icon('loop_track')
            : player.loop === 'queue'
                ? this.icon('loop_queue')
                : this.icon('loop_off');
        const loopText = player.loop
            ? (typeof player.loop === 'string' ? player.loop.charAt(0).toUpperCase() + player.loop.slice(1) : 'On')
            : 'Off';

        const volumeBar = this.createVolumeBar(player.volume);
        const durationStr = this.formatDuration(track.duration);
        const isPlaybackEnded = !player.currentTrack;

        // ─── Status Badge ───
        const statusKey = player.paused
            ? 'commands.nowplaying.status_paused'
            : (isPlaybackEnded ? 'commands.nowplaying.status_stopped' : 'commands.nowplaying.status_playing');
        let statusText = this.formatIcons(await LanguageManager.getTranslation(guildId, statusKey));
        if (player.pauseReasons?.has('mute')) statusText += ` ${this.icon('mute')}`;
        else if (player.pauseReasons?.has('alone')) statusText += ` ${this.icon('hourglass')}`;

        // ─── Header Bar ───
        const titleKey = isPlaybackEnded ? 'musicplayer.queue_completed' : 'commands.nowplaying.title';
        const rawHeaderTitle = await LanguageManager.getTranslation(guildId, titleKey)
            || (isPlaybackEnded ? `${this.icon('check')} Queue Completed` : `${this.icon('music')} Now Playing`);
        const headerTitle = this.formatIcons(rawHeaderTitle);
        const headerText = new TextDisplayBuilder()
            .setContent(`**${headerTitle}**  ·  ${statusText}`);

        const sep1 = new SeparatorBuilder()
            .setSpacing(SeparatorSpacingSize.Small)
            .setDivider(true);

        // ─── Hero Section: Track Info + Aligned Square Thumbnail ───
        const thumbnail = new ThumbnailBuilder()
            .setURL(track.thumbnail || 'https://i.imgur.com/placeholder.png');

        const truncTitle = track.title.length > 52
            ? track.title.substring(0, 49) + '...'
            : track.title;

        const metaParts = [
            `${this.icon('user')} ${requester ? `${requester}` : '`Unknown`'}`,
        ];
        if (durationStr) metaParts.push(`\`${durationStr}\``);
        metaParts.push(`${loopIcon} **${loopText}**`);

        const trackInfoText = new TextDisplayBuilder()
            .setContent(
                `### [${truncTitle}](${track.url})\n` +
                `${platformEmoji} **${platformName}**  ·  ${this.icon('user')} **${track.artist || 'Unknown'}**\n` +
                `-# ${metaParts.join('  ·  ')}`
            );

        const trackSection = new SectionBuilder()
            .addTextDisplayComponents(trackInfoText)
            .setThumbnailAccessory(thumbnail);

        const sep2 = new SeparatorBuilder()
            .setSpacing(SeparatorSpacingSize.Small)
            .setDivider(true);

        // ─── Audio Bar + Up Next ───
        const volIcon = player.volume === 0 ? this.icon('mute') : this.icon('volume');
        let nextLine = `${this.icon('upnext')} **Up Next:** \`Nothing in queue\``;
        if (player.queue.length > 0) {
            const next = player.queue[0];
            const nextTitle = next.title.length > 42
                ? next.title.substring(0, 39) + '...'
                : next.title;
            nextLine = `${this.icon('upnext')} **Up Next:** [${nextTitle}](${next.url})`;
        }

        const statsAndQueueText = new TextDisplayBuilder()
            .setContent(
                `-# ${volIcon}  ${volumeBar}  **${player.volume}%**  ·  ${this.icon('queue')} **${player.queue.length}** track${player.queue.length !== 1 ? 's' : ''}\n` +
                `-# ${nextLine}`
            );

        // ─── Unified Components V2 Container ───
        const container = new ContainerBuilder()
            .setAccentColor(this.getAccentColor(player, track, isPlaybackEnded))
            .addTextDisplayComponents(headerText)
            .addSeparatorComponents(sep1)
            .addSectionComponents(trackSection)
            .addSeparatorComponents(sep2)
            .addTextDisplayComponents(statsAndQueueText);

        if (Array.isArray(actionRows) && actionRows.length > 0) {
            const sep3 = new SeparatorBuilder()
                .setSpacing(SeparatorSpacingSize.Small)
                .setDivider(true);
            container
                .addSeparatorComponents(sep3)
                .addActionRowComponents(...actionRows);
        }

        return [container];
    }

    /**
     * Volume bar احترافي أنيق
     */
    createVolumeBar(volume) {
        const clamped = Math.max(0, Math.min(100, Number(volume) || 0));
        const filled = Math.round(clamped / 10);
        const empty = 10 - filled;
        return '▰'.repeat(filled) + '▱'.repeat(empty);
    }

    /**
     * تحديث الـ embed الحالي
     */
    async updateNowPlayingEmbed(player) {
        if (!player.nowPlayingMessage || !player.currentTrack) return;
        try {
            const buttons = await this.createControlButtons(player);
            const components = await this.buildNowPlayingComponents(player, player.currentTrack, player.guild.id, buttons);
            await player.nowPlayingMessage.edit({
                flags: MessageFlags.IsComponentsV2,
                components
            });
        } catch (error) {
            console.log('⚠️ Error updating now playing embed:', error?.message || error);
            console.error('Error updating now playing embed:', error);
        }
    }

    async handleTrackEnd(player) {
        if (player.queue.length > 0) {
            player.currentTrack = player.queue.shift();
            await player.play();
            await this.updateNowPlayingEmbed(player);
            // Keep the next 2 tracks warm in the background
            this.sequentialPreload(player, player.queue, 2).catch(() => {});
        } else {
            await this.handlePlaybackEnd(player);
        }
    }

    async handlePlaybackEnd(player) {
        if (player.nowPlayingMessage) {
            try {
                const disabledButtons = await this.createControlButtons(player, true);

                // If we still have a track reference (or fallback to lastPlayedTrack), update with the design preserved
                const displayTrack = player.currentTrack || player.lastPlayedTrack;
                if (displayTrack) {
                    const components = await this.buildNowPlayingComponents(player, displayTrack, player.guild.id, disabledButtons);
                    await player.nowPlayingMessage.edit({
                        flags: MessageFlags.IsComponentsV2,
                        components
                    });
                } else {
                    // Fallback: just disable the buttons
                    await player.nowPlayingMessage.edit({
                        flags: MessageFlags.IsComponentsV2,
                        components: disabledButtons
                    });
                }
            } catch (error) {
                console.error('Error disabling buttons on playback end:', error);
            }
        }
        player.currentTrack = null;
        player.nowPlayingMessage = null;
    }

    /**
     * Compact 3-Row Control Deck (never wraps awkwardly on desktop or mobile)
     */
    async createControlButtons(player, disabled = false) {
        const guildId = player.guild.id;
        const sessionId = player.sessionId;
        const requesterId = player.requesterId;

        const t = (key) => LanguageManager.getTranslation(guildId, key);

        // ─── Row 1: Primary Transport Controls (5 crisp icon-only buttons) ───
        const row1 = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`music_seek_back:${requesterId}:${sessionId}`)
                .setEmoji(this.icon('seek_back'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_pause:${requesterId}:${sessionId}`)
                .setEmoji(player.paused ? this.icon('play') : this.icon('pause'))
                .setStyle(player.paused ? ButtonStyle.Success : ButtonStyle.Primary)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_seek_forward:${requesterId}:${sessionId}`)
                .setEmoji(this.icon('seek_forward'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_skip:${requesterId}:${sessionId}`)
                .setEmoji(this.icon('skip'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled || player.queue.length === 0),

            new ButtonBuilder()
                .setCustomId(`music_stop:${requesterId}:${sessionId}`)
                .setEmoji(this.icon('stop'))
                .setStyle(ButtonStyle.Danger)
                .setDisabled(disabled)
        );

        // ─── Row 2: Playback Modes & Quick Info (5 compact buttons on 1 row) ───
        let loopEmoji, loopStyle;
        if (player.loop === 'track') {
            loopEmoji = this.icon('loop_track');
            loopStyle = ButtonStyle.Success;
        } else if (player.loop === 'queue') {
            loopEmoji = this.icon('loop_queue');
            loopStyle = ButtonStyle.Success;
        } else {
            loopEmoji = this.icon('loop_off');
            loopStyle = ButtonStyle.Secondary;
        }

        const row2 = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`music_volume:${requesterId}:${sessionId}`)
                .setLabel(`${player.volume}%`)
                .setEmoji(player.volume === 0 ? this.icon('mute') : this.icon('volume'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_loop:${requesterId}:${sessionId}`)
                .setEmoji(loopEmoji)
                .setStyle(loopStyle)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_shuffle:${requesterId}:${sessionId}`)
                .setEmoji(this.icon('shuffle'))
                .setStyle(player.shuffle ? ButtonStyle.Success : ButtonStyle.Secondary)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_autoplay:${requesterId}:${sessionId}`)
                .setEmoji(this.icon('autoplay'))
                .setStyle(player.autoplay ? ButtonStyle.Success : ButtonStyle.Secondary)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_queue:${requesterId}:${sessionId}`)
                .setLabel(`${player.queue.length}`)
                .setEmoji(this.icon('queue'))
                .setStyle(player.queue.length > 0 ? ButtonStyle.Primary : ButtonStyle.Secondary)
                .setDisabled(disabled)
        );

        // ─── Row 3: Lyrics & Library Actions (4 sleek buttons on 1 row) ───
        const lyricsLabel = (await t('buttons.lyrics')) || 'Lyrics';
        const liveLabel = (await t('buttons.live_lyrics')) || 'Live';
        const shortLiveLabel = liveLabel.length > 10 ? 'Live' : liveLabel;

        const row3 = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`music_lyrics:${requesterId}:${sessionId}`)
                .setLabel(lyricsLabel)
                .setEmoji(this.icon('lyrics'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled || !player.hasLyrics()),

            new ButtonBuilder()
                .setCustomId(`music_live_lyrics:${requesterId}:${sessionId}`)
                .setLabel(shortLiveLabel)
                .setEmoji(this.icon('live_lyrics'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled || !player.currentLyrics?.parsed),

            new ButtonBuilder()
                .setCustomId(`music_like:${requesterId}:${sessionId}`)
                .setEmoji(this.icon('like'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled),

            new ButtonBuilder()
                .setCustomId(`music_add_playlist:${requesterId}:${sessionId}`)
                .setLabel('Playlist')
                .setEmoji(this.icon('add'))
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled)
        );

        return [row1, row2, row3];
    }

    async createQueueAdditionMessage(tracks, guildId, isPlaylist) {
        if (isPlaylist) {
            return this.formatIcons(await LanguageManager.getTranslation(guildId, 'musicmanager.playlist_added_to_queue', {
                count: tracks.length
            }));
        }
        const track = tracks[0];
        return this.formatIcons(await LanguageManager.getTranslation(guildId, 'musicmanager.track_added_to_queue', {
            title: track?.title || 'Unknown Track'
        }));
    }

    getPlatformEmoji(platform) {
        const emojis = {
            youtube: this.icon('youtube'),
            spotify: this.icon('spotify'),
            soundcloud: this.icon('soundcloud'),
            direct: this.icon('link')
        };
        return emojis[platform] || this.icon('music');
    }
}

module.exports = MusicEmbedManager;