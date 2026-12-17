const {
  Client,
  GatewayIntentBits,
  Collection,
  Events,
  ActivityType,
  PermissionFlagsBits,
  Options
} = require("discord.js");
const PlayerStateManager = require("./src/PlayerStateManager");
const MusicPlayer = require("./src/MusicPlayer");
const fsPromises = require("fs").promises;

const path = require("path");
const fs = require("fs");
const chalk = require("chalk");
const { joinVoiceChannel, VoiceConnectionStatus } = require("@discordjs/voice");
const MusicEmbedManager = require("./src/MusicEmbedManager");
const EmojiManager = require("./src/EmojiManager");

// Shared module-level caches so 18+ bots don't duplicate disk I/O or command Maps in RAM
let cachedEventHandlers = null;
let sharedCommands = null;
let sharedAliases = null;
let audioCacheCleanedOnStartup = false;

function getSharedHandlers() {
  if (cachedEventHandlers && sharedCommands && sharedAliases) {
    return { events: cachedEventHandlers, commands: sharedCommands, aliases: sharedAliases };
  }

  cachedEventHandlers = [];
  const eventsPath = path.join(__dirname, "events");
  if (!fs.existsSync(eventsPath)) {
    fs.mkdirSync(eventsPath, { recursive: true });
  }
  try {
    const eventFiles = fs.readdirSync(eventsPath).filter((file) => file.endsWith(".js"));
    for (const file of eventFiles) {
      cachedEventHandlers.push(require(path.join(eventsPath, file)));
    }
    console.log(chalk.green(`✓ Loaded ${cachedEventHandlers.length} shared event handlers.`));
  } catch (error) {
    console.log(chalk.yellow("⚠ No events directory found, using default events."));
  }

  sharedCommands = new Collection();
  sharedAliases = new Map();
  const prefixCommandsPath = path.join(__dirname, "commands/custom");
  try {
    if (fs.existsSync(prefixCommandsPath)) {
      const files = fs.readdirSync(prefixCommandsPath).filter((file) => file.endsWith(".js"));
      for (const file of files) {
        const command = require(path.join(prefixCommandsPath, file));
        if (!command.name) continue;
        sharedCommands.set(command.name.toLowerCase(), command);
        if (command.aliases && Array.isArray(command.aliases)) {
          for (const alias of command.aliases) {
            sharedAliases.set(alias.toLowerCase(), command);
          }
        }
      }
      console.log(chalk.green(`✓ Loaded ${sharedCommands.size} shared prefix commands.`));
    }
  } catch (error) {
    console.log(chalk.red("❌ Error loading commands handlers:"), error);
  }

  return { events: cachedEventHandlers, commands: sharedCommands, aliases: sharedAliases };
}

// Helper to clean up and sanitize error logs, especially for ChildProcessError
function cleanErrorReason(reason) {
  if (!reason) return reason;
  
  if (reason.name === 'ChildProcessError' || (reason.command && 'stdout' in reason)) {
    // If it was terminated intentionally (e.g. SIGTERM/killed when song is skipped/stopped), suppress it
    if (reason.signalCode === 'SIGTERM' || reason.killed) {
      return null;
    }
    // Truncate stdout and stderr to avoid massive binary/text printouts
    return {
      message: reason.message,
      command: reason.command,
      exitCode: reason.exitCode,
      signalCode: reason.signalCode,
      stderr: typeof reason.stderr === 'string' ? reason.stderr.substring(0, 1000) : reason.stderr,
      stdout: typeof reason.stdout === 'string' ? (reason.stdout.length > 200 ? `[Truncated ${reason.stdout.length} chars]` : reason.stdout) : reason.stdout
    };
  }
  return reason;
}

process.setMaxListeners(100);

// Handle global errors to prevent the process from exiting
process.on('unhandledRejection', (reason, promise) => {
  const clean = cleanErrorReason(reason);
  if (clean === null) return; // Suppress normal SIGTERM exits
  console.error('Unhandled Rejection at:', promise, 'reason:', clean);
});

process.on('uncaughtException', (error, origin) => {
  console.error(`Caught exception: ${error}\n` + `Exception origin: ${origin}`);

  // Specific Discord API error handling (Unknown interaction, Interaction already acknowledged)
  if (error.code === 10062 || error.code === 40060) {
    console.log(chalk?.yellow ? chalk.yellow('ℹ️ Discord interaction error handled, continuing...') : 'ℹ️ Discord interaction error handled, continuing...');
    return;
  }
});


module.exports = async function runSingleBot(botRow) {
  const token = process.env[botRow.env_key];
  if (!token) {
    console.log(chalk.red(`❌ Missing token for bot: ${botRow.slug}`));
    return null;
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
    // High-performance, low-memory cache settings for multi-bot deployments
    makeCache: Options.cacheWithLimits({
      MessageManager: 0, // Music bot doesn't need to retain message history
      PresenceManager: 0,
      ReactionManager: 0,
      ReactionUserManager: 0,
      ThreadManager: 0,
      ThreadMemberManager: 0,
      StageInstanceManager: 0,
      GuildScheduledEventManager: 0,
      GuildBanManager: 0,
      GuildInviteManager: 0,
      GuildEmojiManager: 0,
      GuildStickerManager: 0,
      BaseGuildEmojiManager: 0,
      AutoModerationRuleManager: 0,
      ApplicationCommandManager: 0,
      GuildMemberManager: {
        maxSize: 10,
        keepOverLimit: (member) => member.id === client.user?.id || Boolean(member.voice?.channelId),
      },
      UserManager: {
        maxSize: 10,
        keepOverLimit: (user) =>
          user.id === client.user?.id ||
          client.guilds.cache.some((g) => Boolean(g.voiceStates.cache.get(user.id)?.channelId)),
      },
    }),
    sweepers: {
      ...Options.defaultSweeperSettings,
      messages: {
        interval: 120, // Sweep messages every 2 minutes
        lifetime: 15,  // Discard older than 15s
      },
      users: {
        interval: 300, // Sweep users every 5 min
        filter: () => (user) =>
          user.id !== client.user?.id &&
          !client.guilds.cache.some((g) => Boolean(g.voiceStates.cache.get(user.id)?.channelId)),
      },
      guildMembers: {
        interval: 300,
        filter: () => (member) => member.id !== client.user?.id && !member.voice?.channelId,
      },
    },
  });

  async function cleanupAudioCache() {
    const cacheDir = path.join(__dirname, "audio_cache");

    try {
      if (fs.existsSync(cacheDir)) {
        const files = await fsPromises.readdir(cacheDir);
        const protectedFiles = PlayerStateManager.getProtectedCacheFiles();

        let deletedCount = 0;
        let skippedCount = 0;

        for (const file of files) {
          const absolutePath = path.join(cacheDir, file);

          if (protectedFiles.has(path.resolve(absolutePath))) {
            skippedCount++;
            continue;
          }

          try {
            await fsPromises.unlink(absolutePath);
            deletedCount++;
          } catch (err) {
            console.error(
              chalk.red(`❌ Failed to delete ${file}:`),
              err.message
            );
          }
        }
      } else {
        fs.mkdirSync(cacheDir, { recursive: true });
      }
    } catch (error) {
      console.error(
        chalk.red("❌ Failed to cleanup audio cache:"),
        error.message
      );
    }
  }

  async function restoreSavedPlayers(client) {
    const savedStates = PlayerStateManager.getAllStates(client.config.slug);
    const entries = Object.entries(savedStates || {});
    if (entries.length === 0) return;

    console.log(
      chalk.cyan(`🔄 Found ${entries.length} saved session(s) to restore...`)
    );

    for (const [guildId, state] of entries) {
      try {
        // Wait for guild to be available in cache
        let guild = client.guilds.cache.get(guildId);

        if (!guild) {
          // Try fetching with retry logic for sharding
          let retries = 3;
          while (!guild && retries > 0) {
            try {
              await new Promise((resolve) => setTimeout(resolve, 1000)); // Wait 1 second
              guild = await client.guilds.fetch(guildId).catch(() => null);
              if (guild) break;
            } catch (error) {
              retries--;
            }
          }
        }

        if (!guild) {
          console.log(
            chalk.yellow(
              `⚠️ Guild ${guildId} not found or not accessible, removing state...`
            )
          );
          await PlayerStateManager.removeState(client.config.slug, guildId);
          continue;
        }

        const voiceChannelId = state.voiceChannelId;
        const textChannelId = state.textChannelId;

        if (!voiceChannelId || !textChannelId) {
          await PlayerStateManager.removeState(client.config.slug, guildId);
          continue;
        }

        // Check for active session data before restoring (skip if it's only saved settings)
        const hasSessionData = state.currentTrack || (Array.isArray(state.queue) && state.queue.length > 0);
        const sessionAgeMs = Date.now() - (state.updatedAt || 0);
        const MAX_SESSION_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours

        if (!hasSessionData || sessionAgeMs > MAX_SESSION_AGE_MS) {
          if (hasSessionData && sessionAgeMs > MAX_SESSION_AGE_MS) {
            console.log(chalk.yellow(`⏳ Skipping expired session for guild ${guildId} (last updated ${Math.floor(sessionAgeMs / 3600000)}h ago)`));
            await PlayerStateManager.removeState(client.config.slug, guildId);
          }
          continue;
        }

        let voiceChannel = guild.channels.cache.get(voiceChannelId) || null;
        if (!voiceChannel) {
          voiceChannel = await guild.channels
            .fetch(voiceChannelId)
            .catch(() => null);
        }

        let textChannel = guild.channels.cache.get(textChannelId) || null;
        if (!textChannel) {
          textChannel = await guild.channels
            .fetch(textChannelId)
            .catch(() => null);
        }

        const isVoiceValid =
          voiceChannel &&
          typeof voiceChannel.isVoiceBased === "function" &&
          voiceChannel.isVoiceBased();
        const isTextValid =
          textChannel &&
          typeof textChannel.isTextBased === "function" &&
          textChannel.isTextBased();

        if (!isVoiceValid || !isTextValid) {
          console.log(
            chalk.yellow(
              `⚠️ Invalid channels for guild ${guild.name}, removing state...`
            )
          );
          await PlayerStateManager.removeState(client.config.slug, guildId);
          continue;
        }

        const player = new MusicPlayer(guild, textChannel, voiceChannel, client.config.slug);
        client.players.set(guildId, player);

        try {
          await player.restoreFromState(state);
          console.log(
            chalk.green(
              `✅ Successfully restored session for guild ${guild.name}`
            )
          );
        } catch (error) {
          console.error(
            chalk.red(
              `❌ Failed to restore music session for guild ${guild.name} (${guildId}):`
            ),
            error.message
          );
          client.players.delete(guildId);
          player.cleanup();
          await PlayerStateManager.removeState(client.config.slug, guildId);
        }
      } catch (error) {
        console.error(
          chalk.red(
            `❌ Error during session restoration for guild ${guildId}:`
          ),
          error.message
        );
        await PlayerStateManager.removeState(client.config.slug, guildId);
      }
    }
  }

  client.restoreSessions = async () => {
    await restoreSavedPlayers(client);
    if (!audioCacheCleanedOnStartup) {
      audioCacheCleanedOnStartup = true;
      await cleanupAudioCache();
    }
  };

  // attach DB configs
  client.config = botRow;
  client.prefix = botRow.prefix || "-";

  // guard: ensure channels array exists
  const channelsArr = Array.isArray(botRow.channels) ? botRow.channels : [];
  client.allowedChannels = new Set(
    channelsArr.map((c) => String(c.channel_id))
  );

  const { events: sharedEvents, commands, aliases } = getSharedHandlers();
  client.commands = commands;
  client.prefixCommands = commands;
  client.aliases = aliases;
  client.players = new Collection();
  client.emojiManager = new EmojiManager(client);
  client.musicEmbedManager = new MusicEmbedManager(client);

  // Attach shared event handlers
  for (const event of sharedEvents) {
    if (event.once) {
      client.once(event.name, (...args) => event.execute(...args));
    } else {
      client.on(event.name, (...args) => event.execute(...args));
    }
  }

  // Pre-compile volume shorthand regex once per bot instead of per message
  const prefixEscaped = (client.prefix || "-").replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const volumeShorthandRegex = new RegExp(`^(${prefixEscaped})?v([+-]?\\d+)$`, 'i');

  // Handle prefix and alias messages
  client.on("messageCreate", async (message) => {
    if (message.author.bot) return;

    // channel filtering — if allowedChannels is empty, allow all (optionally change)
    if (
      client.allowedChannels.size > 0 &&
      !client.allowedChannels.has(message.channel.id)
    )
      return;

    let content = message.content.trim();
    if (!content) return;

    // shorthand volume: v10 -> v 10, v+10 -> v +10
    const vMatch = content.match(volumeShorthandRegex);
    if (vMatch) {
      content = (vMatch[1] || "") + "v " + vMatch[2];
    }

    // PREFIX COMMANDS
    if (content.startsWith(client.prefix)) {
      const args = content.slice(client.prefix.length).trim().split(/\s+/);
      const commandName = args.shift()?.toLowerCase();
      if (!commandName) return;

      const command = client.commands.get(commandName) || client.aliases.get(commandName);

      if (!command) return;

      // Check for send messages permission
      if (message.guild && !message.channel.permissionsFor(client.user)?.has(PermissionFlagsBits.SendMessages)) {
        return;
      }

      try {
        await command.execute(message, args, client);
      } catch (err) {
        console.error(err);
      }

      return;
    }

    // NON-PREFIX ALIASES
    const args = content.split(/\s+/);
    const rawName = args.shift()?.toLowerCase();
    const command = client.aliases.get(rawName) || client.commands.get(rawName);
    if (!command) return;

    // Check for send messages permission
    if (message.guild && !message.channel.permissionsFor(client.user)?.has(PermissionFlagsBits.SendMessages)) {
      return;
    }

    try {
      await command.execute(message, args, client);
    } catch (err) {
      console.error(err);
    }
  });

  // Global error handlers to prevent process crashes
  client.on('error', (error) => {
    console.error(chalk.red(`❌ Client error for ${client.config.slug}:`), error);
  });



  // READY event — use Events.ClientReady (this is the fix)
  client.once(Events.ClientReady, async () => {
    console.log(
      chalk.green(`🤖 ${client.user.tag} online (bot: ${client.config.slug})`)
    );

    // auto join if settings provided (expect IDs as strings)
    const settings = botRow.settings || {};
    if (settings.auto_join_guild && settings.auto_join_channel) {
      try {
        // fetch guild and channel
        const guild = await client.guilds.fetch(
          String(settings.auto_join_guild)
        );
        const channel = await guild.channels.fetch(
          String(settings.auto_join_channel)
        );

        if (!channel) throw new Error("Target channel not found.");

        // robustly check for voice-capable channel
        const isVoice =
          typeof channel.isVoiceBased === "function"
            ? channel.isVoiceBased()
            : ["GUILD_VOICE", "GUILD_STAGE_VOICE"].includes(channel.type);

        if (isVoice) {
          const connection = joinVoiceChannel({
            channelId: channel.id,
            guildId: guild.id,
            adapterCreator: guild.voiceAdapterCreator,
            group: botRow.slug,
            selfDeaf: settings.self_deaf ?? true,
            selfMute: settings.self_mute ?? false,
          });

          connection.setMaxListeners?.(50);
          // Handle connection errors to prevent crash
          connection.on('error', (error) => {
            console.error(chalk.red("🚨 Voice connection error in auto-join:"), error.message);
          });

          console.log(chalk.green("↪ Joined voice channel for auto-join."));
        } else {
          console.log(chalk.yellow("⚠ Target channel is not voice-based."));
        }
      } catch (e) {
        console.log(chalk.red("❌ Auto join failed:"), e.message);
      }
    }

    // activity
    try {
      client.user.setActivity({
        name: `${botRow.name} Music`,
        type: ActivityType.Listening,
      });
    } catch (e) {
      console.log(chalk.yellow("⚠ Unable to set activity:"), e.message);
    }

    // Sync custom Application Emojis before restoring sessions so embeds use them immediately
    await client.emojiManager.sync();

    // Add restore function to client for shard manager to call
    await client.restoreSessions();
  });

  // attempt login and handle possible login errors
  try {
    await client.login(token);
  } catch (loginErr) {
    console.log(
      chalk.red(`❌ Failed to login bot ${botRow.slug}:`),
      loginErr.message
    );
    return null;
  }

  return client;
};
