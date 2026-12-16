import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import { Actions } from "../actions.js";
import { quiet, UserError } from "../discord.js";
import { Engine, explain } from "./engine.js";
import { payload } from "./publisher.js";

// Logical destination for repository posts in content/announcements.
export const announcementsChannel = "announcements";
export const announcementPrefix = "announce-post:";
const { ManageGuild } = PermissionFlagsBits;

type Draft = { owner: string; id: string; hash: string };

export function repositoryAnnouncements(engine?: Engine) {
  const drafts = new Actions<Draft>();

  function available() {
    if (!engine)
      throw new UserError(
        "Repository announcements need community publishing. Set COMMUNITY_ENABLED=true and DISCORD_ANNOUNCEMENTS_CHANNEL_ID.",
      );
    return engine;
  }

  function posts(engine: Engine) {
    return engine.db
      .items()
      .filter(
        ({ post }) =>
          post.channel === announcementsChannel &&
          !post.id.startsWith("roadmap:") &&
          !post.events,
      );
  }

  function find(engine: Engine, id: string) {
    const item = posts(engine).find(({ post }) => post.id === id);
    if (!item)
      throw new UserError(
        `No announcement with ID ${id} in content/announcements. Run /community sync and try again.`,
      );
    if (item.row?.status === "published")
      throw new UserError(`Announcement ${id} has already been published.`);
    return item.post;
  }

  function requireManager(permissions: { has(p: bigint): boolean } | null) {
    if (!permissions?.has(ManageGuild))
      throw new UserError("You need Manage Server to publish an announcement.");
  }

  return {
    async autocomplete(interaction: AutocompleteInteraction<"cached">) {
      if (!engine || !interaction.memberPermissions.has(ManageGuild))
        return interaction.respond([]);
      const query = interaction.options.getFocused().toLowerCase();
      await interaction.respond(
        posts(engine)
          .filter(
            ({ post, row }) =>
              post.enabled &&
              !["published", "skipped"].includes(row?.status ?? ""),
          )
          .map(({ post }) => ({
            name: [post.id, post.title].filter(Boolean).join(" · "),
            value: post.id,
          }))
          .filter(({ name }) => name.toLowerCase().includes(query))
          .reverse()
          .slice(0, 25)
          .map(({ name, value }) => ({ name: name.slice(0, 100), value })),
      );
    },

    async preview(interaction: ChatInputCommandInteraction<"cached">) {
      requireManager(interaction.member.permissions);
      const engine = available();
      if (interaction.options.getChannel("channel"))
        throw new UserError(
          "Repository announcements always go to the announcements channel. Remove the channel option.",
        );
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const post = find(engine, interaction.options.getString("post", true));
      const message = payload(post, engine.c, engine.db);
      drafts.add(interaction.id, {
        owner: interaction.user.id,
        id: post.id,
        hash: post.hash,
      });
      const controls = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${announcementPrefix}publish:${interaction.id}`)
          .setStyle(ButtonStyle.Primary)
          .setLabel("Publish"),
        new ButtonBuilder()
          .setCustomId(`${announcementPrefix}cancel:${interaction.id}`)
          .setStyle(ButtonStyle.Secondary)
          .setLabel("Cancel"),
      );
      await interaction.editReply({
        content: `Preview of ${post.id} for <#${engine.c.channels[post.channel]}>. Edit it in the community repository.`,
        embeds: message.embeds,
        files: message.files,
        components: [controls],
        allowedMentions: quiet,
      });
    },

    async button(interaction: ButtonInteraction<"cached">) {
      const [action, key] = interaction.customId
        .slice(announcementPrefix.length)
        .split(":");
      const draft = drafts.get(key);
      if (!draft || draft.owner !== interaction.user.id)
        throw new UserError(
          "This announcement preview is unavailable. Run /announce again.",
        );
      drafts.remove(key);
      if (action !== "publish") {
        await interaction.update({
          content: "Announcement cancelled.",
          embeds: [],
          attachments: [],
          components: [],
        });
        return;
      }
      requireManager(interaction.member.permissions);
      const engine = available();
      await interaction.deferUpdate();
      const post = find(engine, draft.id);
      if (post.hash !== draft.hash)
        throw new UserError(
          `Announcement ${post.id} changed after this preview. Run /announce again.`,
        );
      engine.db.audit(
        interaction.user.id,
        "announce",
        JSON.stringify({ id: post.id }),
      );
      try {
        await engine.send(interaction.guild, post, "publish");
      } catch (error) {
        throw new UserError(
          `${explain(error)} Check /community history ${post.id} and use /community retry once fixed.`,
        );
      }
      const row = engine.db.row(post.id);
      const link =
        row?.channel && row.message
          ? ` [Open it](https://discord.com/channels/${interaction.guildId}/${row.channel}/${row.message}).`
          : "";
      await interaction.editReply({
        content: `Published ${post.id} in <#${row?.channel ?? engine.c.channels[post.channel]}>.${link}`,
        embeds: [],
        attachments: [],
        components: [],
        allowedMentions: quiet,
      });
    },
  };
}
