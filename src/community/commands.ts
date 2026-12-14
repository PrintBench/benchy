import {
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Guild,
} from "discord.js";
import { quiet, UserError } from "../discord.js";
import { log, errorDetails } from "../log.js";
import { instant, type Post } from "./content.js";
import { Engine, explain } from "./engine.js";
import { payload, recover } from "./publisher.js";

const permission = PermissionFlagsBits.ManageGuild;
const descriptions = {
  status: "Show scheduler and synchronisation health",
  queue: "List scheduled and overdue posts",
  history: "Inspect deliveries, failures and uncertain outcomes",
  preview: "Preview a post privately",
  publish: "Publish a post now",
  skip: "Skip a post",
  reschedule: "Change the publication time",
  sync: "Refresh community content and the roadmap feed",
  pause: "Pause automatic publishing",
  resume: "Resume automatic publishing",
  retry: "Retry a failed delivery",
  validate: "Refresh and validate content and channels",
  resolve: "Recheck delivery or confirm a message is absent",
};
const destructive = [
  "publish",
  "skip",
  "reschedule",
  "pause",
  "resume",
  "retry",
  "resolve",
];
const builder = new SlashCommandBuilder()
  .setName("community")
  .setDescription("Manage community publishing")
  .setDefaultMemberPermissions(permission);
for (const [name, description] of Object.entries(descriptions)) {
  builder.addSubcommand((s) => {
    s.setName(name).setDescription(description);
    if (
      ["preview", "publish", "skip", "reschedule", "retry", "resolve"].includes(
        name,
      )
    )
      s.addStringOption((o) =>
        o
          .setName("id")
          .setDescription("Content ID")
          .setAutocomplete(true)
          .setRequired(true),
      );
    if (name === "reschedule")
      s.addStringOption((o) =>
        o
          .setName("at")
          .setDescription(
            "ISO date and time with offset, e.g. 2027-01-12T12:00:00Z",
          )
          .setRequired(true),
      );
    if (["queue", "history", "validate"].includes(name))
      s.addIntegerOption((o) =>
        o.setName("page").setDescription("Page number").setMinValue(1),
      );
    if (name === "resolve")
      s.addBooleanOption((o) =>
        o
          .setName("absent")
          .setDescription(
            "I checked Discord and verified the message is absent. Permit manual retry.",
          ),
      );
    if (destructive.includes(name))
      s.addBooleanOption((o) =>
        o.setName("confirm").setDescription("Set true to confirm this action"),
      );
    return s;
  });
}
builder.addSubcommandGroup((g) =>
  g
    .setName("digest")
    .setDescription("Generate the latest completed reporting period")
    .addSubcommand((s) =>
      s.setName("preview").setDescription("Preview a weekly digest privately"),
    )
    .addSubcommand((s) =>
      s
        .setName("publish")
        .setDescription("Publish the weekly digest")
        .addBooleanOption((o) =>
          o.setName("confirm").setDescription("Set true to publish"),
        ),
    ),
);
export const communityCommand = builder.toJSON();

function time(value?: number | null) {
  return value ? "<t:" + Math.floor(value / 1000) + ":f>" : "never";
}
export async function communityInteraction(
  i: ChatInputCommandInteraction | AutocompleteInteraction,
  guild: Guild,
  engine: Engine,
) {
  const { db } = engine;
  const allowed =
    i.guildId === db.guild && i.memberPermissions?.has(permission);
  if (i.isAutocomplete()) {
    const q = i.options.getFocused().toLowerCase();
    const ids = allowed
      ? [
          ...new Set([
            ...db.items().map((p) => p.post.id),
            ...db.history().map((r) => r.id),
          ]),
        ]
      : [];
    return i.respond(
      ids
        .filter((id) => id.toLowerCase().includes(q))
        .slice(0, 25)
        .map((value) => ({ name: value, value })),
    );
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const name = i.options.getSubcommand();
  const digest = i.options.getSubcommandGroup() === "digest";
  const id = i.options.getString("id") ?? "";
  const confirmed = i.options.getBoolean("confirm") === true;
  const action = (digest ? "digest " : "") + name;
  const info = { action, actor: i.user.id, id, confirmed };
  async function run(): Promise<string | Post> {
    if (!allowed) throw new UserError("Manage Server required");
    db.audit(
      i.user.id,
      action,
      JSON.stringify({
        ...info,
        at: i.options.getString("at"),
        absent: i.options.getBoolean("absent"),
      }),
    );
    log("info", "community_admin", info);
    if (destructive.includes(name) && !confirmed)
      throw new UserError("Repeat with confirm: true to " + action);
    const page = i.options.getInteger("page") ?? 1;
    function list(lines: string[]) {
      if (!lines.length) return "No entries.";
      return (
        "Page " +
        page +
        "/" +
        Math.ceil(lines.length / 8) +
        "\n" +
        (lines
          .slice((page - 1) * 8, page * 8)
          .map((l) => l.slice(0, 230))
          .join("\n") || "No entries.")
      );
    }
    if (digest) {
      const post = await engine.digest(Date.now(), name === "publish");
      if (!post) return "No matching activity in the latest completed period.";
      if (name === "preview") return post;
      await engine.send(guild, post, "publish");
      return "Published " + post.id;
    }
    function roadmapStatus() {
      if (!engine.c.roadmap.enabled) return "";
      const { synced, current, queue } = db.roadmap();
      return [
        "Roadmap RSS " + time(synced),
        current
          ? current.id + " · " + queue.length + " items behind this batch"
          : "No batch pending",
        db.read("roadmapError", ""),
      ]
        .filter(Boolean)
        .join(" · ");
    }
    const items = db.items();
    const pending = items.filter(
      ({ post, row }) =>
        post.enabled &&
        (!post.id.startsWith("roadmap:") || engine.c.roadmap.enabled) &&
        !["skipped", "published"].includes(row?.status ?? ""),
    );
    const snapshot = db.snapshot();
    switch (name) {
      case "status":
        return [
          db.read("paused", false) ? "Paused" : "Active",
          "Scheduler " + time(db.read("tick", 0)),
          "Last sync " +
            time(snapshot.synced) +
            " · " +
            snapshot.errors.length +
            " validation errors",
          "Pending " +
            pending.length +
            " · next " +
            time(
              pending.find(
                (p) =>
                  (p.post.expires ?? Infinity) > Date.now() &&
                  (!p.row || p.row.status === "scheduled"),
              )?.at,
            ),
          "Last published " +
            time(Math.max(0, ...db.history().map((r) => r.published ?? 0))),
          roadmapStatus(),
          db.read("syncError", ""),
          db.read("digestError", ""),
        ]
          .filter(Boolean)
          .join("\n");
      case "queue":
        return list(
          pending.map(({ post, row, at }) =>
            [
              post.id,
              post.channel,
              time(at),
              (post.expires ?? Infinity) <= Date.now()
                ? "expired"
                : (row?.status ?? (at < Date.now() ? "overdue" : "scheduled")),
            ].join(" · "),
          ),
        );
      case "history":
        return list(
          db
            .history()
            .map((r) =>
              [
                r.id,
                r.status,
                time(r.published ?? r.last),
                r.channel && "<#" + r.channel + ">",
                r.message,
                r.error,
                r.attempts + " attempts",
              ]
                .filter(Boolean)
                .join(" · "),
            ),
        );
      case "validate": {
        await Promise.all([engine.sync(), engine.refreshRoadmap(true)]);
        const errors = await engine.validate(guild);
        return errors.length ? list(errors) : "Content and channels valid.";
      }
      case "sync": {
        const [result] = await Promise.all([
          engine.syncAndMaintain(guild),
          engine.refreshRoadmap(true),
        ]);
        return (
          result.posts.length +
          " posts, " +
          result.errors.length +
          " validation errors.\n" +
          roadmapStatus()
        );
      }
      case "pause":
      case "resume":
        db.write("paused", name === "pause");
        return name === "pause"
          ? "Automatic publishing paused."
          : "Automatic publishing resumed.";
      case "skip":
        db.change(id, "skip");
        return "Skipped " + id;
      case "reschedule": {
        const date = instant(i.options.getString("at", true));
        db.change(id, "reschedule", date);
        return id + " scheduled " + time(date);
      }
      case "resolve": {
        const row = db.row(id);
        if (row?.status !== "uncertain")
          throw new UserError("No uncertain delivery for this ID");
        if (await recover(guild, db, row))
          return "Found and recorded the original message.";
        if (!i.options.getBoolean("absent"))
          return "No match. Verify manually before using absent: true.";
        if (Date.now() - row.last < 300000)
          throw new UserError(
            "Wait five minutes after the attempt before clearing it.",
          );
        db.change(id, "absent");
        return "Recorded as absent. Use retry to send.";
      }
    }
    const item = items.find((p) => p.post.id === id);
    if (!item) throw new UserError("Unknown post");
    if (name === "preview") return item.post;
    if (name !== "publish" && name !== "retry")
      throw new UserError("Unknown command");
    await engine.send(guild, item.post, name);
    return "Published " + id;
  }
  try {
    const result = await run();
    if (typeof result === "string")
      await i.editReply({
        content: result.slice(0, 2000),
        allowedMentions: quiet,
      });
    else {
      const { content, files, embeds } = payload(result, engine.c, db);
      await i.editReply({ content, files, embeds, allowedMentions: quiet });
    }
  } catch (error) {
    log("error", "community_command_failed", {
      ...info,
      ...errorDetails(error),
    });
    await i.editReply({
      content: explain(error).slice(0, 2000),
      allowedMentions: quiet,
    });
  }
}
