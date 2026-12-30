import type { CommunityOverrides } from "./environment.js";
import { Temporal } from "@js-temporal/polyfill";
import { parseDocument } from "yaml";
import { z } from "zod";
import { createHash } from "node:crypto";
import { UserError } from "../discord.js";
import { embedColors } from "../embeds.js";

const key = z.string().regex(/^[a-zA-Z0-9][\w-]{0,63}$/);
const snowflake = z.string().regex(/^\d{17,20}$/);
export const image = z
  .string()
  .regex(/^[A-Za-z0-9][\w-]{0,99}\.(png|jpe?g|webp)$/i);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const repo = z.string().regex(/^[\w-]+\/[\w-][\w.-]*$/);
const seriesSchema = z.strictObject({
  name: z.string().trim().min(1).max(240),
  channel: key,
  asset: image.nullable().optional(),
  color: z.int().min(0).max(0xffffff).default(0x2878bc),
  emoji: z.string().max(12).optional(),
  footer: z.string().max(500).optional(),
  enabled: z.boolean().default(true),
  time: clock.optional(),
});
const defaults: Record<string, z.input<typeof seriesSchema>> = {
  development: {
    name: "Development Monday",
    channel: "dev-updates",
    asset: "development-monday.png",
    color: 0x00d7f5,
  },
  tips: {
    name: "Tuesday Tips",
    channel: "print-talk",
    asset: "tuesday-tips.png",
    color: 0xffa600,
  },
  spotlight: {
    name: "PrintBench Spotlight",
    channel: "feature-spotlight",
    asset: "printbench-spotlight.png",
    color: 0xcb43ff,
  },
  labs: {
    name: "PrintBench Labs",
    channel: "dev-updates",
    asset: "labs.png",
    color: 0x904cff,
  },
  filament: {
    name: "Filament Friday",
    channel: "print-talk",
    asset: "filament-friday.png",
    color: 0xff427e,
  },
  showcase: {
    name: "Showcase Saturday",
    channel: "show-your-prints",
    asset: "showcase-saturday.png",
    color: 0x24e3a2,
  },
  weekly: {
    name: "The PrintBench Weekly",
    channel: "general",
    asset: "weekly.png",
    color: 0x20c9ff,
    emoji: "📰",
  },
  installation: {
    name: "Installation Tips",
    channel: "install-help",
    asset: "installation-tips.png",
    color: 0x01fbfe,
  },
  // Matches the branding of announcements written with /announce.
  announcement: {
    name: "PrintBench · Announcement",
    channel: "announcements",
    asset: null,
    color: embedColors.printBench,
  },
};
const positive = z.int().positive().max(20000);
const strings = z.array(z.string()).default([]);
const schema = z.strictObject({
  enabled: z.boolean().default(false),
  start_paused: z.boolean().default(false),
  repository: z
    .strictObject({
      enabled: z.boolean().default(true),
      owner: z
        .string()
        .regex(/^[\w-]+$/)
        .default("PrintBench"),
      name: z
        .string()
        .regex(/^[\w-][\w.-]*$/)
        .default("printbench-community"),
      branch: z
        .string()
        .regex(/^[\w-][\w./-]*$/)
        .default("main"),
      sync_interval_minutes: positive.default(15),
    })
    .prefault({}),
  scheduling: z
    .strictObject({
      timezone: z.string().default("Europe/London"),
      start_date: z.iso.date().optional(),
      default_publish_time: clock.default("12:00"),
      check_interval_seconds: positive.default(60),
      max_posts_per_day: positive.default(1),
      min_interval_minutes: z.int().nonnegative().default(240),
      max_attempts: positive.default(3),
    })
    .prefault({}),
  channels: z.record(key, snowflake),
  references: z.record(key, snowflake),
  mention_roles: z.array(snowflake).default([]),
  series: z.record(key, seriesSchema),
  roadmap: z
    .strictObject({
      enabled: z.boolean().default(false),
      channel: key.default("roadmap"),
      batch_size: z.int().min(1).max(5).default(3),
      backlog_interval_minutes: positive.default(1440),
      poll_minutes: positive.default(15),
    })
    .prefault({}),
  digest: z
    .strictObject({
      enabled: z.boolean().default(false),
      channel: key.optional(),
      day: z
        .enum([
          "monday",
          "tuesday",
          "wednesday",
          "thursday",
          "friday",
          "saturday",
          "sunday",
        ])
        .default("sunday"),
      time: clock.default("18:00"),
      period_days: positive.default(7),
      skip_empty: z.boolean().default(true),
      repositories: z.array(repo).min(1).optional(),
      excluded_repositories: strings,
      excluded_authors: z
        .array(z.string())
        .default(["dependabot[bot]", "github-actions[bot]"]),
      excluded_labels: z
        .array(z.string())
        .default(["dependencies", "housekeeping"]),
      excluded_events: strings,
    })
    .prefault({}),
});
export type Settings = z.output<typeof schema>;
export function weeklyAsset(c: Settings) {
  return c.repository.enabled &&
    c.series.weekly.enabled &&
    c.digest.repositories
    ? (c.series.weekly.asset ?? undefined)
    : undefined;
}
export function settings(
  raw: string,
  channelIds: Record<string, string> = {},
  overrides?: CommunityOverrides,
  references: Record<string, string> = {},
) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new UserError("COMMUNITY_CONFIG must be valid JSON");
  }
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    (input.series !== undefined &&
      (!input.series ||
        typeof input.series !== "object" ||
        Array.isArray(input.series)))
  )
    throw new UserError(
      "Expected a settings object with optional series mapping",
    );
  for (const [name, values] of Object.entries(overrides?.sections ?? {})) {
    const legacy = input[name];
    if (
      legacy !== undefined &&
      (!legacy || typeof legacy !== "object" || Array.isArray(legacy))
    )
      throw new UserError("Invalid community settings for " + name);
    input[name] = { ...legacy, ...values };
  }
  const series = { ...defaults };
  for (const [name, value] of Object.entries(input.series ?? {})) {
    if (
      !key.safeParse(name).success ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      throw new UserError("Invalid series");
    series[name] = { ...series[name], ...value };
  }
  if (
    input.channels !== undefined &&
    (!input.channels ||
      typeof input.channels !== "object" ||
      Array.isArray(input.channels))
  )
    throw new UserError("Invalid community channel mapping");
  for (const [id, fields] of Object.entries(overrides?.series ?? {})) {
    series[id] = { ...series[id], ...fields };
  }
  const channels = { ...input.channels, ...channelIds };
  const result = schema.safeParse({
    ...input,
    ...overrides?.root,
    series,
    channels,
    references: { ...channels, ...references },
  });
  if (!result.success)
    throw new UserError(
      "Invalid settings: " +
        result.error.issues.map((i) => i.path.join(".")).join(", "),
    );
  const c = result.data;
  try {
    Temporal.Now.zonedDateTimeISO(c.scheduling.timezone);
  } catch {
    throw new UserError("Invalid scheduling.timezone");
  }
  if (c.roadmap.enabled && !Object.hasOwn(c.channels, c.roadmap.channel))
    throw new UserError(
      "Missing roadmap channel mapping for " + c.roadmap.channel,
    );
  if (c.digest.enabled && !c.digest.repositories)
    throw new UserError("Set COMMUNITY_DIGEST_REPOSITORIES");
  return c;
}
export function localTime(date: string, time: string, zone: string) {
  return Temporal.PlainDateTime.from(date + "T" + time).toZonedDateTime(zone, {
    disambiguation: "reject",
  }).epochMilliseconds;
}
export function localDate(now: number, c: Settings) {
  return Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(c.scheduling.timezone)
    .toPlainDate();
}
export function midnight(now: number, c: Settings) {
  return localDate(now, c).toZonedDateTime(c.scheduling.timezone)
    .epochMilliseconds;
}
export function instant(value: string) {
  if (!z.iso.datetime({ offset: true }).safeParse(value).success)
    throw new UserError("Use an ISO timestamp with Z or UTC offset");
  return Temporal.Instant.from(value).epochMilliseconds;
}
const metadata = z.strictObject({
  id: z.string().regex(/^[\w-][\w.-]{0,79}$/),
  title: z.string().trim().min(1).max(256).optional(),
  series: key.optional(),
  channel: key,
  day: z.int().min(0).max(36500).optional(),
  publish_at: z.string().optional(),
  asset: image.nullable().optional(),
  enabled: z.boolean().default(true),
  priority: z.int().default(0),
  expires_at: z.string().optional(),
  tags: strings,
  // Benchy posts every community post as an embed. `embed` is still
  // accepted so older files stay valid.
  format: z.literal("embed").optional(),
  mention_role: snowflake.optional(),
});
export type Post = {
  url?: string;
  color?: number;
  id: string;
  title?: string;
  series?: string;
  channel: string;
  at: number;
  // Set from publish_at, so automatic delivery ignores the pacing limits.
  timed?: boolean;
  expires?: number;
  asset?: string;
  enabled: boolean;
  priority: number;
  role?: string;
  body: string;
  hash: string;
  events?: string[];
};
export function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
// The original campaign used banner filenames and bold headings before
// series IDs existed. Explicit frontmatter always takes precedence.
function starterSeries(m: z.output<typeof metadata>, heading?: string) {
  if (m.asset === "weekly.png") return "weekly";
  if (m.channel === "announcements") return "announcement";
  if (m.asset === "spotlight.png") return "spotlight";
  for (const [id, brand] of Object.entries(defaults)) {
    if (m.asset && m.asset === brand.asset) return id;
    if (heading === brand.name && m.channel === brand.channel) return id;
  }
  if (
    m.channel === "install-help" &&
    (heading === "Installation tip" || heading === "Backup reminder")
  )
    return "installation";
}
export function parsePost(source: string, c: Settings, start?: string): Post {
  const match = /^---\n([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/.exec(
    source.replaceAll("\r\n", "\n"),
  );
  if (!match || !match[2].trim())
    throw new UserError("Missing frontmatter or body");
  const doc = parseDocument(match[1], {
    schema: "core",
    resolveKnownTags: false,
  });
  if (doc.errors.length || doc.warnings.length)
    throw new UserError("Invalid YAML");
  const raw = doc.toJS({ maxAliasCount: 0 });
  if (raw?.format === "message")
    throw new UserError(
      "Benchy posts every community post as an embed. Remove format: message.",
    );
  const result = metadata.safeParse(raw);
  if (!result.success)
    throw new UserError(
      "Invalid metadata: " +
        result.error.issues
          .map((i) => i.path.join(".") || "unknown field")
          .join(", "),
    );
  const m = result.data;
  if ((m.day === undefined) === (m.publish_at === undefined))
    throw new UserError("Specify exactly one of day or publish_at");
  let body = match[2].trim();
  const heading = /^\*\*([^*\n]+)\*\*[ \t]*\n+/.exec(body);
  const series = m.series ?? starterSeries(m, heading?.[1]);
  let title = m.title;
  const brand = series ? c.series[series] : undefined;
  if (series && !Object.hasOwn(c.series, series))
    throw new UserError("Unknown series");
  if (series && brand && heading) {
    const text = heading[1].trim();
    const label = text === brand.name || text === defaults[series]?.name;
    if (label || text === title || (!title && text.length <= 256)) {
      if (!label) title = text;
      body = body.slice(heading[0].length).trim();
    }
  }
  const channel = m.channel === "default" && brand ? brand.channel : m.channel;
  if (!Object.hasOwn(c.channels, channel))
    throw new UserError("Unmapped channel " + channel);
  if (m.mention_role && !c.mention_roles.includes(m.mention_role))
    throw new UserError("Unapproved role");
  const s = c.scheduling;
  const base = s.start_date ?? start;
  if (m.day !== undefined && !base)
    throw new UserError("Missing campaign start_date");
  const at =
    m.publish_at !== undefined
      ? instant(m.publish_at)
      : localTime(
          Temporal.PlainDate.from(base!).add({ days: m.day! }).toString(),
          brand?.time ?? s.default_publish_time,
          s.timezone,
        );
  const expires =
    m.expires_at === undefined ? undefined : instant(m.expires_at);
  if (expires !== undefined && expires <= at)
    throw new UserError("Expiry must follow publication");
  return {
    id: m.id,
    title,
    series,
    channel,
    at,
    timed: m.publish_at !== undefined,
    expires,
    asset: (m.asset === undefined ? brand?.asset : m.asset) ?? undefined,
    enabled:
      m.enabled &&
      (brand?.enabled ?? true) &&
      !(c.digest.enabled && series === "weekly"),
    priority: m.priority,
    role: m.mention_role,
    body,
    hash: hash(source),
  };
}
