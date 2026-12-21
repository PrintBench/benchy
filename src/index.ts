import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Routes,
} from "discord.js";
import type { Guild, GuildMember } from "discord.js";
import { commands, commandHandlers } from "./commands.js";
import { loadConfig } from "./config.js";
import { contributorClaims } from "./contributors.js";
import {
  checkDiscordSetup,
  DiscordSetupError,
  drainJobs,
  quiet,
  reconcileMemberEvents,
  UserError,
  validateGuild,
} from "./discord.js";
import { releasePoller, webServer } from "./github.js";
import { errorDetails, log } from "./log.js";
import { Store } from "./store.js";

import {
  communityCommand,
  communityInteraction,
} from "./community/commands.js";
import { settings } from "./community/content.js";
import { Engine, explain } from "./community/engine.js";
import { GitHub } from "./community/provider.js";

const config = loadConfig();
const store = new Store(config.dataDirectory);
function loadCommunity() {
  if (!config.community) return;
  try {
    const c = settings(
      config.community.raw,
      config.community.channels,
      config.community.overrides,
      {
        "welcome-and-rules": config.rules,
        welcome: config.welcome,
        support: config.support,
        releases: config.releases,
      },
    );
    if (c.enabled)
      return new Engine(
        c,
        store.community(config.guild),
        new GitHub(config.community.token),
      );
  } catch (error) {
    log("error", "community_configuration", {
      reason: explain(error),
      ...errorDetails(error),
    });
  }
}
const community = loadCommunity();
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  allowedMentions: quiet,
  rest: { timeout: 15_000, retries: 0 },
});
// Repositories matched only by an owner wildcard announce releases through webhooks.
const pollers = config.watch.repositories.map(
  (repository) =>
    [`poll_releases:${repository}`, releasePoller(repository, store)] as const,
);
function pollReleases() {
  for (const [name, poll] of pollers) startTask(name, poll);
}
const active = new Map<string, Promise<void>>();
const intervals: NodeJS.Timeout[] = [];
let shuttingDown = false;
let configuredGuild: Guild | undefined;
const claims = contributorClaims(config, store, () =>
  guildReady() ? configuredGuild : undefined,
);
const handleCommand = commandHandlers(config, store, claims, community);

function startTask(name: string, action: () => Promise<unknown>) {
  if (active.has(name) || shuttingDown) return;
  const promise = Promise.resolve()
    .then(async () => {
      await action();
    })
    .catch((error) =>
      log("error", name, {
        ...errorDetails(
          error instanceof DiscordSetupError ? error.cause : error,
        ),
        ...(error instanceof DiscordSetupError ? { step: error.step } : {}),
        ...(error instanceof UserError ? { message: error.message } : {}),
      }),
    )
    .finally(() => {
      active.delete(name);
    });
  active.set(name, promise);
}

function guildReady() {
  return (
    !shuttingDown && client.isReady() && configuredGuild?.available === true
  );
}

async function configureDiscord() {
  if (configuredGuild || !client.isReady()) return;
  const applicationId = client.user.id;
  const guild = await checkDiscordSetup(
    "fetch_discord_guild",
    "Check DISCORD_GUILD_ID and verify that the Discord application for DISCORD_TOKEN is installed on that server.",
    () => client.guilds.fetch(config.guild),
  );
  await validateGuild(guild, config);
  await checkDiscordSetup(
    "register_guild_commands",
    "Check that Benchy was installed on this server with the bot and applications.commands scopes.",
    () =>
      client.rest.put(
        Routes.applicationGuildCommands(applicationId, guild.id),
        { body: community ? [...commands, communityCommand] : commands },
      ),
  );
  if (shuttingDown) return;
  configuredGuild = guild;
  if (community) {
    const refresh = () =>
      startTask("community_sync", async () => {
        await community.syncAndMaintain(guild);
      });
    const tick = () => {
      if (guildReady())
        startTask("community_scheduler", () => community.tick(guild));
    };
    startTask("community_start", async () => {
      try {
        await community.syncAndMaintain(guild);
      } finally {
        tick();
        await community.validate(guild);
      }
    });
    intervals.push(
      setInterval(
        refresh,
        community.c.repository.sync_interval_minutes * 60000,
      ),
      setInterval(tick, community.c.scheduling.check_interval_seconds * 1000),
    );
  }
  log("info", "discord_ready", {
    guild: guild.id,
    application: applicationId,
  });
  startTask("reconcile_members", () => reconcileMemberEvents(guild, store));
  startTask("drain_deliveries", () =>
    drainJobs(guild, config, store, () => community?.greeting()),
  );
}

function trackJoin(member: GuildMember) {
  if (
    shuttingDown ||
    member.guild.id !== config.guild ||
    member.user.bot ||
    !member.joinedTimestamp
  )
    return;
  try {
    if (member.pending)
      store.rememberScreening(member.id, member.joinedTimestamp);
    else store.welcome(member.id, member.joinedTimestamp);
  } catch (error) {
    log("error", "record_join_failed", {
      member: member.id,
      ...errorDetails(error),
    });
  }
}

client.on(Events.GuildMemberAdd, trackJoin);
client.on(Events.GuildMemberUpdate, (previous, current) => {
  if (previous.pending === true && !current.pending) trackJoin(current);
});
client.on(Events.InteractionCreate, (interaction) => {
  if (
    community &&
    interaction.guildId === config.guild &&
    guildReady() &&
    (interaction.isChatInputCommand() || interaction.isAutocomplete()) &&
    interaction.commandName === "community"
  ) {
    startTask("interaction:" + interaction.id, () =>
      communityInteraction(interaction, configuredGuild!, community),
    );
    return;
  }
  if (
    interaction.isAutocomplete() &&
    interaction.commandName === "announce" &&
    interaction.guildId === config.guild &&
    guildReady()
  ) {
    startTask(`interaction:${interaction.id}`, () =>
      handleCommand(interaction),
    );
    return;
  }
  if (interaction.guildId !== config.guild || !interaction.isRepliable())
    return;
  startTask(`interaction:${interaction.id}`, () =>
    guildReady()
      ? handleCommand(interaction)
      : interaction.reply({
          content: "Benchy is still connecting. Try again shortly.",
          flags: MessageFlags.Ephemeral,
        }),
  );
});
client.on(Events.Error, (error) =>
  log("error", "discord_client_error", errorDetails(error)),
);
client.on(Events.ShardError, (error) =>
  log("error", "discord_gateway_error", errorDetails(error)),
);
client.once(Events.ClientReady, () =>
  startTask("configure_discord", configureDiscord),
);

const server = webServer(
  config,
  store,
  guildReady,
  () => !shuttingDown,
  claims?.complete,
);
server.on("error", (error) => {
  log("error", "http_server_failed", errorDetails(error));
  void shutdown(1);
});

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "shutting_down", { exitCode });
  const timeout = setTimeout(() => process.exit(exitCode || 1), 25_000).unref();
  for (const interval of intervals) clearInterval(interval);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.allSettled(active.values());
  await client.destroy();
  store.close();
  clearTimeout(timeout);
  process.exitCode = exitCode;
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
server.listen(config.port, "0.0.0.0", () =>
  log("info", "http_listening", { port: config.port }),
);
pollReleases();
intervals.push(
  setInterval(pollReleases, 5 * 60_000),
  setInterval(() => startTask("configure_discord", configureDiscord), 30_000),
  setInterval(() => {
    if (guildReady())
      startTask("reconcile_members", () =>
        reconcileMemberEvents(configuredGuild!, store),
      );
  }, 30_000),
  setInterval(() => {
    if (guildReady())
      startTask("drain_deliveries", () =>
        drainJobs(configuredGuild!, config, store, () => community?.greeting()),
      );
  }, 2_000),
);
try {
  await client.login(config.token);
} catch (error) {
  log("error", "discord_login_failed", errorDetails(error));
  await shutdown(1);
}
