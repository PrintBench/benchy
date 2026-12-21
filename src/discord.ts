import { createHash } from "node:crypto";
import {
  ChannelType,
  EmbedBuilder,
  escapeMarkdown,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import type {
  AnyThreadChannel,
  ForumChannel,
  Guild,
  GuildMember,
  GuildTextBasedChannel,
  Message,
  MessageCreateOptions,
} from "discord.js";
import type { Config } from "./config.js";
import { embedColors, linkButtons, printBenchLogo } from "./embeds.js";
import {
  channelOverwrites,
  coversSupportAudience,
  isRoleGated,
} from "./permissions.js";
import { errorDetails, log } from "./log.js";
import type { Ban, Job, Store } from "./store.js";

export const quiet = { parse: [], repliedUser: false } as const;
const deliveryMarkerPrefix = "Benchy • ";
const deliveryNonceLength = 24;
export const deliveryMarkerLength =
  deliveryMarkerPrefix.length + deliveryNonceLength;
const {
  ViewChannel,
  SendMessages,
  SendMessagesInThreads,
  ReadMessageHistory,
  EmbedLinks,
  BanMembers,
  MentionEveryone,
  ManageThreads,
} = PermissionFlagsBits;

export class UserError extends Error {}

export class DiscordSetupError extends UserError {
  constructor(
    readonly step: string,
    hint: string,
    cause: unknown,
  ) {
    super(hint, { cause });
  }
}

export function discordStatus(error: unknown) {
  return typeof error === "object" && error !== null && "status" in error
    ? (error.status as number)
    : undefined;
}

export function discordCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

export async function checkDiscordSetup<T>(
  step: string,
  hint: string,
  request: () => Promise<T>,
) {
  try {
    return await request();
  } catch (error) {
    const code = discordCode(error);
    if (code === 50001 || code === 50013 || code === 10003 || code === 10004)
      throw new DiscordSetupError(step, hint, error);
    throw error;
  }
}

export function member(guild: Guild, id: string) {
  return guild.members.fetch({ user: id, force: true, cache: false });
}

export function assertBotPermissions(
  channel: {
    permissionsFor(
      member: GuildMember,
    ): { has(permissions: bigint[]): boolean } | null;
    id: string;
  },
  bot: GuildMember,
  permissions: bigint[],
) {
  if (!channel.permissionsFor(bot)?.has(permissions)) {
    throw new UserError(
      `Benchy is missing permissions in channel ${channel.id}.`,
    );
  }
}

export async function textChannel(guild: Guild, id: string) {
  const channel = await guild.channels.fetch(id, { force: true });
  if (
    !channel ||
    (channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildAnnouncement)
  ) {
    throw new UserError(
      `Channel ${id} must be a text or announcements channel.`,
    );
  }
  return channel;
}

// Scheduled community posts may go to a forum, where each one becomes a post.
export async function textOrForumChannel(guild: Guild, id: string) {
  const channel = await guild.channels.fetch(id, { force: true });
  if (
    !channel ||
    (channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildAnnouncement &&
      channel.type !== ChannelType.GuildForum)
  ) {
    throw new UserError(
      `Channel ${id} must be a text, announcements or forum channel.`,
    );
  }
  return channel;
}

export async function supportForum(guild: Guild, id: string) {
  const forum = await guild.channels.fetch(id, { force: true });
  if (forum?.type !== ChannelType.GuildForum)
    throw new UserError(`Channel ${id} must be a forum.`);
  return forum;
}

export function isSolvedTag(tag: { name: string }) {
  return tag.name.trim().toLowerCase() === "solved";
}

export function initialSupportTag(
  forum: Awaited<ReturnType<typeof supportForum>>,
) {
  return forum.availableTags.find((tag) => !tag.moderated && !isSolvedTag(tag));
}

export async function staffChannel(
  guild: Guild,
  config: Config,
  kind: keyof Config["github"] | "audit",
) {
  const feed = kind === "audit" ? undefined : config.github[kind];
  const channel = await textChannel(guild, feed?.channel ?? config.audit);
  const botRole = guild.members.me?.roles.botRole?.id;
  const roles = botRole
    ? [...config.moderators, botRole]
    : [...config.moderators];
  const optIn = feed?.role;
  if (optIn) roles.push(optIn);
  if (!isRoleGated(guild.id, channelOverwrites(channel), roles, optIn)) {
    throw new UserError(`Channel ${channel.id} needs private role overwrites.`);
  }
  return channel;
}

export async function validateGuild(guild: Guild, config: Config) {
  const bot = await checkDiscordSetup(
    "fetch_bot_membership",
    "Check that the Discord application for DISCORD_TOKEN is installed on the server named by DISCORD_GUILD_ID.",
    () => guild.members.fetchMe({ force: true }),
  );
  await checkDiscordSetup(
    "fetch_server_roles",
    "Check DISCORD_GUILD_ID and verify that Benchy is still a member of that server.",
    () => guild.roles.fetch(),
  );
  for (const id of [
    config.releaseRole,
    config.github.pull.role,
    config.github.issue.role,
    ...config.moderators,
  ]) {
    if (!guild.roles.cache.has(id))
      throw new UserError(`Discord role ${id} is missing.`);
  }
  if (!bot.permissions.has(BanMembers))
    throw new UserError("Benchy needs Ban Members.");
  function checkChannel<T>(
    setting: string,
    id: string,
    request: () => Promise<T>,
  ) {
    return checkDiscordSetup(
      setting,
      `Check that channel ${id} is on the configured server and grant the Benchy role View Channel there.`,
      request,
    );
  }
  const [releases, pulls, issues, audit, welcome, forum] = await Promise.all([
    checkChannel("DISCORD_RELEASES_CHANNEL_ID", config.releases, () =>
      textChannel(guild, config.releases),
    ),
    checkChannel(
      "DISCORD_GITHUB_PULL_CHANNEL_ID",
      config.github.pull.channel,
      () => staffChannel(guild, config, "pull"),
    ),
    checkChannel(
      "DISCORD_GITHUB_ISSUE_CHANNEL_ID",
      config.github.issue.channel,
      () => staffChannel(guild, config, "issue"),
    ),
    checkChannel("DISCORD_MOD_LOG_CHANNEL_ID", config.audit, () =>
      staffChannel(guild, config, "audit"),
    ),
    checkChannel("DISCORD_WELCOME_CHANNEL_ID", config.welcome, () =>
      textChannel(guild, config.welcome),
    ),
    checkChannel("DISCORD_SUPPORT_FORUM_ID", config.support, () =>
      supportForum(guild, config.support),
    ),
    checkChannel("DISCORD_RULES_CHANNEL_ID", config.rules, () =>
      textChannel(guild, config.rules),
    ),
  ]);
  const publishing = [
    ViewChannel,
    SendMessages,
    ReadMessageHistory,
    EmbedLinks,
  ];
  for (const channel of [releases, pulls, issues, audit, welcome])
    assertBotPermissions(channel, bot, publishing);
  if (!guild.roles.cache.get(config.releaseRole)?.mentionable) {
    assertBotPermissions(releases, bot, [MentionEveryone]);
  }

  assertBotPermissions(forum, bot, [
    ViewChannel,
    SendMessages,
    ReadMessageHistory,
    ManageThreads,
  ]);
  if (forum.flags.has("RequireTag") && !initialSupportTag(forum)) {
    throw new UserError(
      "The Support forum needs an available non-moderated tag or optional tags.",
    );
  }
  const sources = await Promise.all(
    config.sources.map((id) =>
      checkChannel("DISCORD_SUPPORT_SOURCE_IDS", id, () =>
        textChannel(guild, id),
      ),
    ),
  );
  for (const source of sources) {
    assertBotPermissions(source, bot, publishing);
    if (
      source.type !== ChannelType.GuildText ||
      source.flags.has("IsSpoilerChannel") ||
      source.nsfw !== forum.nsfw ||
      !coversSupportAudience(
        guild.roles.everyone.permissions.bitfield,
        guild.id,
        channelOverwrites(source),
        channelOverwrites(forum),
      )
    ) {
      throw new UserError(
        `Support cannot safely route from channel ${source.id}.`,
      );
    }
  }
}

export function banReason(ban: Ban) {
  return `Benchy ${ban.id} | Moderator ${ban.moderator} | ${ban.reason.toWellFormed()}`;
}

export async function currentBan(guild: Guild, user: string) {
  try {
    return await guild.bans.fetch({ user, force: true, cache: false });
  } catch (error) {
    if (discordCode(error) !== 10026) throw error;
    return null;
  }
}

function bounded(text: string, size: number) {
  return text.length <= size ? text : `${text.slice(0, size - 1).trimEnd()}…`;
}

type Announcement = {
  embed: EmbedBuilder;
  components?: MessageCreateOptions["components"];
  content?: string;
  flags?: MessageCreateOptions["flags"];
  reply?: MessageCreateOptions["reply"];
  users?: string[];
  roles?: string[];
};

function auditMember(name: string, id: string) {
  return { name, value: `<@${id}>\n\`${id}\``, inline: true };
}

type Greeting = { title: string; description: string };

/** "PrintBench" for the primary repository, else e.g. "PrintBench Pocket". */
export function productName(repository: string, primary: string) {
  if (repository.toLowerCase() === primary.toLowerCase()) return "PrintBench";
  const [owner, name] = repository.split("/");
  return name
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((word) =>
      word.toLowerCase() === owner.toLowerCase()
        ? owner
        : word[0].toUpperCase() + word.slice(1),
    )
    .join(" ");
}
function announcement(
  config: Config,
  job: Job,
  githubPingRole?: string,
  greeting?: Greeting,
): Announcement {
  switch (job.kind) {
    case "release": {
      const { release } = job;
      const repository = job.repository ?? config.repository;
      const product = productName(repository, config.repository);
      const tag = bounded(escapeMarkdown(release.tag), 150);
      const title = release.name
        ? bounded(`${escapeMarkdown(release.name)} · ${tag}`, 256)
        : tag;
      const base = `https://github.com/${repository}/releases`;
      const path = encodeURIComponent(release.tag);
      const releaseUrl = `${base}/tag/${path}`;
      const download =
        release.download === undefined
          ? {
              label: "Download Compose file",
              url: `${base}/download/${path}/compose.yaml`,
            }
          : release.download;
      const summary = release.summary
        ? bounded(escapeMarkdown(release.summary), 1200)
        : "";
      const buttonsFit =
        releaseUrl.length <= 512 && (!download || download.url.length <= 512);
      const embed = new EmbedBuilder()
        .setColor(
          release.prerelease ? embedColors.warning : embedColors.printBench,
        )
        .setAuthor({
          name: `${product} · ${release.prerelease ? "Prerelease" : "Release"}`,
          iconURL: printBenchLogo,
        })
        .setTitle(title)
        .setURL(releaseUrl)
        .setTimestamp(new Date(release.published));
      if (!buttonsFit) {
        embed.setDescription(
          [
            summary,
            [
              `[Release notes](${releaseUrl})`,
              download &&
                `[${escapeMarkdown(download.label)}](${download.url})`,
            ]
              .filter(Boolean)
              .join(" · "),
          ]
            .filter(Boolean)
            .join("\n\n"),
        );
      } else if (summary) {
        embed.setDescription(summary);
      }
      return {
        embed,
        components: buttonsFit
          ? [
              linkButtons(
                ["Release notes", releaseUrl],
                ...(download
                  ? [[download.label, download.url] as [string, string]]
                  : []),
              ),
            ]
          : undefined,
        content: release.prerelease ? undefined : `<@&${config.releaseRole}>`,
        roles: release.prerelease ? [] : [config.releaseRole],
        flags: release.prerelease
          ? MessageFlags.SuppressNotifications
          : undefined,
      };
    }
    case "activity": {
      const pull = job.event === "pull";
      const repository = job.repository ?? config.repository;
      const url = `https://github.com/${repository}/${pull ? "pull" : "issues"}/${job.number}`;
      const embed = new EmbedBuilder()
        .setColor(pull ? embedColors.pullRequest : embedColors.issue)
        .setAuthor({
          name: `${pull ? "Pull request" : "Issue"} #${job.number}`,
        })
        .setTitle(bounded(escapeMarkdown(job.title), 256))
        .setURL(url)
        .addFields(
          { name: "Repository", value: repository, inline: true },
          {
            name: "Opened by",
            value: escapeMarkdown(job.author),
            inline: true,
          },
        );
      return {
        embed,
        components: [
          linkButtons([pull ? "View pull request" : "View issue", url]),
        ],
        content: githubPingRole ? `<@&${githubPingRole}>` : undefined,
        roles: githubPingRole ? [githubPingRole] : undefined,
        flags: githubPingRole ? undefined : MessageFlags.SuppressNotifications,
      };
    }
    case "welcome":
      return {
        content: `Welcome, <@${job.member}>!`,
        users: [job.member],
        embed: new EmbedBuilder()
          .setColor(embedColors.printBench)
          .setTitle(greeting?.title ?? "Getting started with PrintBench")
          .setDescription(
            greeting?.description ??
              `Start in <#${config.rules}>. Ask technical questions in <#${config.support}>. Use \`/info\` for downloads and documentation.`,
          ),
        components: [
          linkButtons(
            [
              "Welcome and rules",
              `https://discord.com/channels/${config.guild}/${config.rules}`,
            ],
            [
              "Support forum",
              `https://discord.com/channels/${config.guild}/${config.support}`,
            ],
          ),
        ],
      };
    case "audit":
      return {
        embed: new EmbedBuilder()
          .setColor(embedColors.danger)
          .setTitle("Member banned")
          .addFields(
            auditMember("Moderator", job.ban.moderator),
            auditMember("Target", job.ban.target),
            { name: "Reason", value: escapeMarkdown(job.ban.reason) },
          )
          .setTimestamp(new Date(job.ban.created)),
      };
    case "member-audit": {
      const entry = job.entry;
      const title = {
        kick: "Member kicked",
        timeout: "Member timed out",
        untimeout: "Member timeout removed",
        contributor: "Contributor role granted",
      }[entry.action];
      const embed = new EmbedBuilder()
        .setColor(
          {
            kick: embedColors.danger,
            timeout: embedColors.warning,
            untimeout: embedColors.printBench,
            contributor: embedColors.printBench,
          }[entry.action],
        )
        .setTitle(title)
        .addFields(
          auditMember("Requested by", entry.moderator),
          auditMember("Member", entry.target),
          { name: "Reason", value: escapeMarkdown(entry.reason) },
        )
        .setTimestamp(new Date(entry.created));
      if (entry.until)
        embed.addFields({
          name: "Ends",
          value: `<t:${Math.floor(entry.until / 1000)}:F>`,
        });
      if (entry.evidence)
        embed.addFields({
          name: "GitHub contribution",
          value: `<${entry.evidence}>`,
        });
      return { embed };
    }
    case "redirect":
      return {
        embed: new EmbedBuilder()
          .setColor(embedColors.printBench)
          .setTitle("Question routed to Support"),
        components: [
          linkButtons([
            "Open Support post",
            `https://discord.com/channels/${config.guild}/${job.thread}`,
          ]),
        ],
        reply: { messageReference: job.message, failIfNotExists: true },
      };
  }
}

export async function findRecentMessage(
  channel: GuildTextBasedChannel,
  since: number,
  matches: (message: Message) => boolean,
) {
  let before: string | undefined;
  for (;;) {
    const messages = await channel.messages.fetch({
      limit: 100,
      before,
      cache: false,
    });
    const threshold = since - 5_000;
    const existing = messages.find(matches);
    if (existing) return existing;
    const oldest = messages.last();
    if (!oldest || messages.size < 100 || oldest.createdTimestamp < threshold)
      return null;
    before = oldest.id;
  }
}

// Finds a forum post that Benchy may have created whose response was lost.
export async function findRecentForumPost(
  forum: ForumChannel,
  bot: string,
  since: number,
  matches: (starter: Message) => boolean,
) {
  const threshold = since - 5_000;
  const find = async (threads: Iterable<AnyThreadChannel>) => {
    for (const thread of threads) {
      if (thread.ownerId !== bot || (thread.createdTimestamp ?? 0) < threshold)
        continue;
      const starter = await thread
        .fetchStarterMessage({ cache: false })
        .catch((error) => {
          if (discordCode(error) !== 10008) throw error;
          return null;
        });
      if (starter && matches(starter)) return thread;
    }
    return null;
  };
  const active = await forum.threads.fetchActive(false);
  const existing = await find(active.threads.values());
  if (existing) return existing;
  let before: Date | undefined;
  for (;;) {
    const archived = await forum.threads.fetchArchived(
      { before, type: "public", limit: 100 },
      false,
    );
    const found = await find(archived.threads.values());
    if (found) return found;
    const oldest = archived.threads.last()?.archiveTimestamp;
    if (
      !archived.hasMore ||
      !oldest ||
      oldest < threshold ||
      (before && oldest >= +before)
    )
      return null;
    before = new Date(oldest);
  }
}

export function deliveryIdentity(id: string) {
  const nonce = createHash("sha256")
    .update(id)
    .digest("hex")
    .slice(0, deliveryNonceLength);
  return { nonce, footer: { text: `${deliveryMarkerPrefix}${nonce}` } };
}

function recoverDelivery(
  channel: GuildTextBasedChannel,
  since: number | null,
  author: string,
  marker: string,
) {
  if (since === null) return null;
  // The marker survives a restart after Discord's nonce window expires.
  return findRecentMessage(
    channel,
    since,
    (message) =>
      message.author.id === author &&
      message.embeds.some((embed) => embed.footer?.text === marker),
  );
}

export async function drainJobs(
  guild: Guild,
  config: Config,
  store: Store,
  greeting?: () => Greeting | undefined,
) {
  for (const row of store.nextJobs()) {
    const { job } = row;
    try {
      const author = guild.client.user.id;
      if (job.kind === "announcement") {
        const channel = await textChannel(guild, job.channel);
        assertBotPermissions(channel, guild.members.me!, [
          ViewChannel,
          SendMessages,
          ReadMessageHistory,
          EmbedLinks,
        ]);
        let firstMessage: string | undefined;
        store.startJob(row.id);
        for (const [index, [first, ...rest]] of job.messages.entries()) {
          const { nonce, footer } = deliveryIdentity(`${row.id}:${index}`);
          const existing = await recoverDelivery(
            channel,
            row.first_attempt,
            author,
            footer.text,
          );
          const posted =
            existing ??
            (await channel.send({
              embeds: [{ ...first, footer }, ...rest],
              allowedMentions: quiet,
              nonce,
              enforceNonce: true,
            }));
          firstMessage ??= posted.id;
        }
        store.sent(row.id, firstMessage!);
        log("info", "delivered", { id: row.id, message: firstMessage });
        continue;
      }
      let channel: GuildTextBasedChannel;
      switch (job.kind) {
        case "welcome": {
          const author = await member(guild, job.member).catch((error) => {
            if (discordCode(error) !== 10007) throw error;
            return null;
          });
          if (
            !author ||
            author.pending ||
            author.user.bot ||
            author.joinedTimestamp !== job.joined
          ) {
            store.sent(row.id, "member no longer eligible");
            continue;
          }
          channel = await textChannel(guild, config.welcome);
          break;
        }
        case "audit":
        case "member-audit":
        case "activity":
          channel = await staffChannel(
            guild,
            config,
            job.kind === "activity" ? job.event : "audit",
          );
          break;
        case "release":
          channel = await textChannel(guild, config.releases);
          if (!job.release.prerelease) {
            const role = await guild.roles.fetch(config.releaseRole, {
              force: true,
            });
            if (!role)
              throw new UserError(
                "The configured Release Pings role is missing.",
              );
            if (!role.mentionable)
              assertBotPermissions(channel, guild.members.me!, [
                MentionEveryone,
              ]);
          }
          break;
        case "redirect":
          channel = await textChannel(guild, job.source);
          break;
      }

      const { nonce, footer } = deliveryIdentity(row.id);
      const existing = await recoverDelivery(
        channel,
        row.first_attempt,
        author,
        footer.text,
      );
      if (existing) {
        store.sent(row.id, existing.id);
        continue;
      }
      let githubPingRole: string | undefined;
      if (job.kind === "activity") {
        const { role: roleId } = config.github[job.event];
        const role = await guild.roles.fetch(roleId, { force: true });
        const bot = guild.members.me;
        if (
          role &&
          (role.mentionable ||
            (bot && channel.permissionsFor(bot)?.has(MentionEveryone)))
        ) {
          githubPingRole = roleId;
        } else {
          log("error", "github_ping_unavailable", {
            channel: channel.id,
            role: roleId,
            message:
              "Check the configured feed role and grant Benchy Mention @everyone, @here, and All Roles in this channel.",
          });
        }
      }
      const { embed, components, content, roles, flags, users, reply } =
        announcement(
          config,
          job,
          githubPingRole,
          job.kind === "welcome" ? greeting?.() : undefined,
        );
      store.startJob(row.id);
      const posted = await channel.send({
        content,
        flags,
        reply,
        nonce,
        enforceNonce: true,
        embeds: [embed.setFooter(footer)],
        components,
        allowedMentions: { parse: [], repliedUser: false, users, roles },
      });
      store.sent(row.id, posted.id);
      log("info", "delivered", { id: row.id, message: posted.id });
    } catch (error) {
      const details = errorDetails(error);
      const status = discordStatus(error);
      const result = JSON.stringify({
        ...details,
        ...(error instanceof UserError ? { message: error.message } : {}),
      });
      if (
        row.attempts >= 11 ||
        error instanceof UserError ||
        (status !== undefined &&
          status >= 400 &&
          status < 500 &&
          status !== 429)
      ) {
        store.fail(row.id, result);
        log("error", "delivery_failed", { id: row.id, ...details });
      } else {
        const delay = Math.min(15 * 60_000, 5_000 * 2 ** row.attempts);
        store.retry(row.id, result, Date.now() + delay);
        log("error", "delivery_retry", { id: row.id, delay, ...details });
      }
    }
  }
}

export async function reconcileMemberEvents(guild: Guild, store: Store) {
  for (const ban of store.pendingBans(Date.now() - 60_000)) {
    try {
      const actual = await currentBan(guild, ban.target);
      if (actual?.reason === banReason(ban)) {
        store.completeBan(ban);
      } else if (ban.created < Date.now() - 5 * 60_000) {
        store.clearBan(ban.id);
        log("error", "ban_could_not_be_confirmed", {
          id: ban.id,
          target: ban.target,
        });
      }
    } catch (error) {
      log("error", "ban_reconcile_failed", {
        id: ban.id,
        ...errorDetails(error),
      });
    }
  }

  for (const { member: id, joined } of store.screeningMembers()) {
    try {
      const checked = await member(guild, id);
      if (checked.joinedTimestamp !== joined || checked.user.bot)
        store.forgetScreening(id, joined);
      else if (!checked.pending) store.welcome(id, joined);
    } catch (error) {
      if (discordCode(error) === 10007) store.forgetScreening(id, joined);
      else
        log("error", "screening_check_failed", { id, ...errorDetails(error) });
    }
  }
}
