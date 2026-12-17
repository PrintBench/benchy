import {
  ChannelType,
  PermissionFlagsBits as P,
  type ForumChannel,
  type Guild,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import {
  assertBotPermissions,
  deliveryIdentity,
  discordStatus,
  findRecentForumPost,
  findRecentMessage,
  initialSupportTag,
  textChannel,
  textOrForumChannel,
  UserError,
} from "../discord.js";
import { project } from "../config.js";
import { printBenchLogo } from "../embeds.js";
import { errorDetails, log } from "../log.js";
import { localDate, weeklyAsset, type Post, type Settings } from "./content.js";
import type { CommunityStore, Row } from "./store.js";

export function backoff(attempt: number) {
  return (
    Math.min(3600000, 30000 * 2 ** Math.min(attempt, 8)) *
    (1 + Math.random() * 0.3)
  );
}
const sendPermissions = [
  P.ViewChannel,
  P.SendMessages,
  P.EmbedLinks,
  P.AttachFiles,
  P.ReadMessageHistory,
];
// Messages only: used where a forum cannot work, such as the welcome message.
export async function textDestination(guild: Guild, id: string) {
  if (!id) throw new UserError("Channel not mapped");
  const channel = await textChannel(guild, id);
  const bot = guild.members.me ?? (await guild.members.fetchMe());
  assertBotPermissions(channel, bot, sendPermissions);
  return channel;
}
// Scheduled posts: a message in a text channel, or a new post in a forum.
// In a forum, Discord's Create Posts permission is Send Messages.
export async function destination(guild: Guild, id: string) {
  if (!id) throw new UserError("Channel not mapped");
  const channel = await textOrForumChannel(guild, id);
  const bot = guild.members.me ?? (await guild.members.fetchMe());
  assertBotPermissions(channel, bot, sendPermissions);
  if (
    channel.type === ChannelType.GuildForum &&
    channel.flags.has("RequireTag") &&
    !initialSupportTag(channel)
  )
    throw new UserError(
      "The forum requires a tag. Add an available non-moderated tag other than Solved.",
    );
  return channel;
}
// Forum posts need a name of up to 100 characters. A recurring series with no
// explicit title gets its date so the posts can be told apart.
export function postName(post: Post, c: Settings) {
  const brand = post.series ? c.series[post.series] : undefined;
  const heading = brand && [brand.emoji, brand.name].filter(Boolean).join(" ");
  const name =
    post.title ??
    (heading
      ? heading + " · " + localDate(post.at, c).toString()
      : post.body
          .split("\n")
          .find((line) => line.trim())!
          .replace(/[*_`~>#|\\]/g, "")
          .replace(/\s+/g, " ")
          .trim());
  return name.slice(0, 100) || post.id;
}
function identity(guild: string, id: string) {
  return deliveryIdentity("community:" + guild + ":" + id);
}
// Keep the recovery marker in the clickable series header so the footer
// can be reserved for editorial text. Older messages use the footer marker.
function seriesUrl(nonce: string) {
  return project.website + "#benchy-" + nonce;
}
export function format(
  post: Post,
  c: Settings,
  guild: string,
): MessageCreateOptions {
  const brand = post.series ? c.series[post.series] : undefined;
  const { nonce, footer } = identity(guild, post.id);
  const heading = brand
    ? [brand.emoji, brand.name].filter(Boolean).join(" ")
    : undefined;
  if (
    post.role &&
    (post.role === guild || !c.mention_roles.includes(post.role))
  )
    throw new UserError("Role not allowed");
  const prefix = post.role ? "<@&" + post.role + ">" : "";
  const common = {
    nonce,
    enforceNonce: true,
    allowedMentions: {
      parse: [] as never[],
      roles: post.role ? [post.role] : [],
      repliedUser: false,
    },
  };
  if (post.format === "message") {
    const content = [
      prefix,
      heading && "**" + heading + "**",
      post.title && "**" + post.title + "**",
      post.body,
      brand?.footer,
      "-# " + footer.text,
    ]
      .filter(Boolean)
      .join("\n");
    if (content.length > 2000)
      throw new UserError(
        "Message exceeds 2,000 characters including branding",
      );
    return { ...common, content };
  }
  if (post.body.length > 4096)
    throw new UserError("Embed description exceeds 4,096 characters");
  return {
    ...common,
    content: prefix || undefined,
    embeds: [
      {
        title: post.title,
        description: post.body,
        url: post.url,
        color: post.color ?? brand?.color,
        author: heading
          ? { name: heading, icon_url: printBenchLogo, url: seriesUrl(nonce) }
          : undefined,
        footer: brand
          ? brand.footer
            ? { text: brand.footer }
            : undefined
          : footer,
        image: post.asset ? { url: "attachment://" + post.asset } : undefined,
      },
    ],
  };
}
export function payload(post: Post, c: Settings, db: CommunityStore) {
  if (post.events) post = { ...post, asset: weeklyAsset(c) };
  const message = format(post, c, db.guild);
  if (post.asset) {
    const file = db.file("assets/" + post.asset);
    if (!file)
      throw new UserError(
        "The image assets/" +
          post.asset +
          " is not cached. Run /community sync and /community validate.",
      );
    message.files = [{ attachment: Buffer.from(file.data), name: post.asset }];
  }
  return message;
}
export async function recover(guild: Guild, db: CommunityStore, row: Row) {
  const { nonce, footer } = identity(guild.id, row.id);
  const marker = footer.text;
  if (!row.channel) throw new UserError("No recorded destination");
  const channel = await textOrForumChannel(guild, row.channel);
  const mine = (m: Message) =>
    m.author.id === guild.client.user.id &&
    (m.content.endsWith("-# " + marker) ||
      m.embeds.some(
        (e) =>
          e.author?.url === seriesUrl(nonce) || e.footer?.text.endsWith(marker),
      ));
  // A forum post's ID is also the ID of its first message.
  const found =
    channel.type === ChannelType.GuildForum
      ? await findRecentForumPost(channel, guild.client.user.id, row.last, mine)
      : await findRecentMessage(channel, row.last, mine);
  if (found) {
    db.finish(row.id, row.last, "published", found.id);
    log("info", "community_recovered", { id: row.id, message: found.id });
  }
  return !!found;
}
async function deliver(
  channel: Awaited<ReturnType<typeof destination>>,
  post: Post,
  c: Settings,
  body: MessageCreateOptions,
) {
  if (channel.type !== ChannelType.GuildForum)
    return (await channel.send(body)).id;
  return (await createForumPost(channel, post, c, body)).id;
}
function createForumPost(
  forum: ForumChannel,
  post: Post,
  c: Settings,
  body: MessageCreateOptions,
) {
  const tag = forum.flags.has("RequireTag")
    ? initialSupportTag(forum)
    : undefined;
  // The recovery marker lives in the body, so the nonce is not needed.
  const message = { ...body };
  delete message.nonce;
  delete message.enforceNonce;
  return forum.threads.create({
    name: postName(post, c),
    message,
    appliedTags: tag ? [tag.id] : [],
  });
}
export async function publish(
  guild: Guild,
  db: CommunityStore,
  c: Settings,
  post: Post,
  mode: "auto" | "publish" | "retry",
) {
  const now = Date.now();
  if (!db.claim(post, c, now, mode)) {
    log("info", "community_blocked", { id: post.id, mode });
    throw new UserError(
      "Already claimed, published, disabled, expired or ineligible. Check queue and history.",
    );
  }
  log("info", "community_attempt", { id: post.id, mode });
  let sending = false;
  let message: string;
  try {
    const body = payload(post, c, db);
    const channel = await destination(guild, c.channels[post.channel]);
    if (post.role) {
      const role = await guild.roles.fetch(post.role, { force: true });
      if (
        !role ||
        (!role.mentionable &&
          !channel.permissionsFor(guild.members.me!)?.has(P.MentionEveryone))
      )
        throw new UserError("Role unavailable or not mentionable");
    }
    // A long permission lookup may outlive a recovery pass or a pause.
    const claim = db.row(post.id);
    if (claim?.status !== "publishing" || claim.last !== now)
      throw new UserError("Delivery claim expired");
    if (mode === "auto" && db.read("paused", false))
      throw new UserError("Paused before send");
    if (Date.now() >= (post.expires ?? Infinity))
      throw new UserError("Expired before send");
    sending = true;
    message = await deliver(channel, post, c, body);
  } catch (error) {
    const status = discordStatus(error);
    const ambiguous =
      sending && !(status && status >= 400 && status < 500 && status !== 408);
    const permanent =
      error instanceof UserError ||
      (status && status >= 400 && status < 500 && ![408, 429].includes(status));
    const row = db.row(post.id)!;
    const reason =
      error instanceof UserError
        ? error.message
        : ambiguous
          ? "Discord outcome uncertain"
          : status
            ? "Discord HTTP " + status
            : "Channel lookup failed";
    const rate = error as {
      rawError?: { retry_after?: number };
      retry_after?: number;
      retryAfter?: number;
    } | null;
    const retryAfter = Math.max(
      Number(rate?.rawError?.retry_after ?? rate?.retry_after) || 0,
      (Number(rate?.retryAfter) || 0) / 1000,
    );
    const retry =
      permanent || ambiguous
        ? null
        : Math.ceil(
            Date.now() + Math.max(retryAfter * 1000, backoff(row.attempts)),
          );
    db.finish(
      post.id,
      now,
      ambiguous ? "uncertain" : "failed",
      null,
      reason,
      retry,
    );
    log("error", "community_failed", {
      id: post.id,
      reason,
      retry,
      ...errorDetails(error),
    });
    if (ambiguous && (await recover(guild, db, row))) return;
    throw new UserError(reason);
  }
  // A failed commit leaves the original claim intact for history reconciliation.
  db.finish(post.id, now, "published", message);
  log("info", "community_published", { id: post.id, message });
}
