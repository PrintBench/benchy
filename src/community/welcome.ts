import type { Guild } from "discord.js";
import { z } from "zod";
import { project } from "../config.js";
import { deliveryIdentity, discordCode, quiet, UserError } from "../discord.js";
import { hash, image, type Settings } from "./content.js";
import { textDestination } from "./publisher.js";
import type { CommunityStore } from "./store.js";

const section = z.strictObject({
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().min(1).max(4096),
});
const schema = z.strictObject({
  greeting: section,
  embeds: z.array(section).min(1).max(10),
  asset: image,
});
export type Welcome = z.output<typeof schema>;

export function parseWelcome(source: string, c: Settings): Welcome {
  const result = schema.safeParse(JSON.parse(source));
  if (!result.success) throw new UserError("Invalid welcome sections or asset");
  const welcome = result.data;
  const target = c.references["welcome-and-rules"];
  if (!target) throw new UserError("Missing welcome-and-rules channel");
  for (const part of [welcome.greeting, ...welcome.embeds]) {
    part.description = part.description.replace(
      /(?<![\w/<])#([a-zA-Z][\w-]*)/g,
      (_, name: string) => {
        if (!Object.hasOwn(c.references, name))
          throw new UserError("Unmapped channel " + name);
        return "<#" + c.references[name] + ">";
      },
    );
    if (part.description.length > 4096)
      throw new UserError("Welcome description too long");
  }
  if (!welcome.greeting.description.includes("<#" + target + ">"))
    throw new UserError("Greeting must link to #welcome-and-rules");
  if (
    welcome.embeds.reduce(
      (n, e) => n + e.title.length + e.description.length,
      0,
    ) > 6000
  )
    throw new UserError("Welcome embeds exceed 6,000 characters");
  return welcome;
}

export async function maintainWelcome(
  guild: Guild,
  db: CommunityStore,
  c: Settings,
) {
  const snapshot = db.snapshot();
  const welcome = snapshot.welcome;
  if (
    !welcome ||
    !c.enabled ||
    db.read("paused", false) ||
    snapshot.config !== hash(JSON.stringify(c))
  )
    return;
  const file = db.file("assets/" + welcome.asset);
  if (!file) return;
  const id = c.references["welcome-and-rules"];
  const channel = await textDestination(guild, id);
  const key = "welcome:" + id;
  const saved = db.read<{ message: string; digest: string } | null>(key, null);
  const digest = hash(
    JSON.stringify(welcome.embeds) + welcome.asset + file.sha,
  );
  const { nonce } = deliveryIdentity(key);
  const marker = project.website + "#benchy-" + nonce;
  const recorded = saved
    ? await channel.messages
        .fetch({ message: saved.message, force: true })
        .catch((error) => {
          if (discordCode(error) !== 10008) throw error;
          return null;
        })
    : null;
  // A previous send can succeed even if its response never reached SQLite.
  const existing =
    recorded ??
    (await channel.messages.fetch({ limit: 100 })).find(
      (m) =>
        m.author.id === guild.client.user.id && m.embeds[0]?.url === marker,
    );
  if (
    existing &&
    (existing.author.id !== guild.client.user.id ||
      existing.embeds[0]?.url !== marker)
  )
    throw new UserError("Unexpected welcome message owner or marker");
  if (recorded && saved?.digest === digest) return;
  if (db.read("paused", false) || db.snapshot().revision !== snapshot.revision)
    return;
  const body = {
    allowedMentions: quiet,
    embeds: welcome.embeds.map((e, i) => ({
      ...e,
      color: 0x20c9ff,
      url: i === 0 ? marker : undefined,
      image:
        i === welcome.embeds.length - 1
          ? { url: "attachment://" + welcome.asset }
          : undefined,
    })),
    files: [{ attachment: Buffer.from(file.data), name: welcome.asset }],
  };
  const message = existing
    ? await existing.edit({ ...body, attachments: [] })
    : await channel.send({
        ...body,
        nonce: deliveryIdentity(key + ":" + (saved?.message ?? "initial"))
          .nonce,
        enforceNonce: true,
      });
  db.write(key, { message: message.id, digest });
}
