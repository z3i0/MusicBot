require("dotenv").config();
const path = require("path");
const chalk = require("chalk");
const { Bot, BotChannel } = require("./models");
const runSingleBot = require("./single-bot-runner");

const activeClients = new Map();

async function startBot(botRow) {
  try {
    console.log(chalk.cyan(`[Supervisor] Launching bot: ${botRow.slug}...`));
    const client = await runSingleBot(botRow);
    if (client) {
      activeClients.set(botRow.slug, client);
      console.log(chalk.green(`🟢 Bot ${botRow.slug} is online (integrated mode)`));
    } else {
      console.log(chalk.yellow(`ℹ️ Bot ${botRow.slug} skipped (missing token or disabled).`));
    }
  } catch (error) {
    console.error(chalk.red(`❌ Failed to start bot ${botRow.slug}:`), error);
  }
}

// Graceful shutdown handling (preserves Discord voice presence across fast restarts)
let isShuttingDown = false;
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(chalk.yellow(`\nReceived ${signal}. Saving sessions for seamless restart...`));

  const saveTasks = [];
  for (const [slug, client] of activeClients.entries()) {
    try {
      if (client.players) {
        for (const player of client.players.values()) {
          try {
            // Pass isShutdown=true so state is persisted & voice connection is NOT explicitly destroyed
            const task = player.cleanup?.(true);
            if (task && typeof task.then === "function") {
              saveTasks.push(task);
            }
          } catch (e) {}
        }
      }
      // NOTE: Intentionally do NOT call client.destroy() here!
      // client.destroy() sends WS Close Code 1000 which tells Discord to immediately kick
      // the bot out of all voice channels. Exiting directly lets Discord hold the voice
      // session during the restart grace window (~15-30s) so the restarted process
      // seamlessly takes over without leaving/rejoining the voice channel.
      console.log(chalk.gray(`Saved state for bot: ${slug}`));
    } catch (err) {
      // ignore individual cleanup errors
    }
  }

  if (saveTasks.length > 0) {
    await Promise.race([
      Promise.allSettled(saveTasks),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }

  process.exit(0);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

(async () => {
  console.log(chalk.bold.blue("🚀 Starting Unified Multi-Bot System (Single Process Mode)..."));

  const bots = await Bot.findAll({
    where: { status: "active" },
    include: { model: BotChannel, as: "channels" },
  });

  if (!bots.length) {
    console.log(chalk.yellow("⚠️ No active bots found in database."));
    return;
  }

  console.log(chalk.blue(`Found ${bots.length} active bot(s). Launching in staggered batches...`));

  const BATCH_SIZE = 4;
  for (let i = 0; i < bots.length; i += BATCH_SIZE) {
    const batch = bots.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map((botRow) => startBot(botRow)));
    if (i + BATCH_SIZE < bots.length) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  console.log(chalk.green.bold(`✅ All active bots initialized. Running: ${activeClients.size}/${bots.length}`));
})();