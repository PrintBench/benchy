import { Temporal } from "@js-temporal/polyfill";
import { escapeMarkdown } from "discord.js";
import { project } from "../config.js";
import { UserError } from "../discord.js";
import { log } from "../log.js";
import { hash, localDate, type Post, type Settings } from "./content.js";
import type { GitHub } from "./provider.js";
import type { CommunityStore } from "./store.js";

const weekdays = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];
export function period(c: Settings, now: number) {
  const d = c.digest;
  const today = localDate(now, c);
  const offset = (today.dayOfWeek - 1 - weekdays.indexOf(d.day) + 7) % 7;
  // Recurring digests use Temporal's compatible DST rule (later in a gap,
  // earlier in a fold). A transition must not stall the ordinary post queue.
  const boundary = (days: number) =>
    today
      .subtract({ days })
      .toPlainDateTime(Temporal.PlainTime.from(d.time))
      .toZonedDateTime(c.scheduling.timezone).epochMilliseconds;
  const pending = offset === 0 && boundary(0) > now;
  const days = pending ? 7 : offset;
  const end = boundary(days);
  const start = boundary(days + d.period_days);
  return { start, end, pending, id: "weekly:" + start + "-" + end };
}

type Activity = {
  id: number;
  title: string;
  name?: string;
  tag_name?: string;
  html_url: string;
  author?: { login: string };
  user?: { login: string; type: string };
  labels?: { name: string }[];
  created_at: string;
  closed_at?: string;
  published_at?: string;
  draft?: boolean;
  pull_request?: { merged_at?: string };
};
type Event = { section: string; key: string; line: string };
const headings = {
  release: "🚀 Releases",
  feature: "✨ New Features",
  fix: "🐛 Bug Fixes",
  docs: "📚 Documentation",
  pull: "🔀 Merged pull requests",
  opened: "📥 New issues",
  closed: "✅ Closed issues",
  contributor: "🤝 First merged contributions",
};
type Kind = keyof typeof headings;
function includes(values: string[], name: string) {
  return values.some((v) => v.toLowerCase() === name.toLowerCase());
}
async function* pages(api: GitHub, path: string) {
  for (let page = 1; ; page++) {
    const data = await api.request<Activity[]>(
      path + (path.includes("?") ? "&" : "?") + "per_page=100&page=" + page,
    );
    yield* data;
    if (data.length < 100) return;
  }
}
export async function generate(
  api: GitHub,
  db: CommunityStore,
  c: Settings,
  now: number,
): Promise<Post | null> {
  const d = c.digest;
  const brand = c.series.weekly;
  const channel = d.channel ?? brand.channel;
  if (!brand.enabled || !d.repositories || !Object.hasOwn(c.channels, channel))
    throw new UserError(
      "Configure weekly series, channel and digest repositories",
    );
  const { start, end, id } = period(c, now);
  const seen = new Set<string>();
  for (const row of db.history()) {
    if (
      ["published", "publishing", "uncertain"].includes(row.status) &&
      row.id !== id
    )
      for (const key of JSON.parse(row.events)) seen.add(key);
  }
  for (const { post, row } of db.items()) {
    if (post.id !== id && post.events && (!row || row.status === "scheduled"))
      for (const key of post.events) seen.add(key);
  }
  const events: Event[] = [];
  const inRange = (date?: string) =>
    !!date && Date.parse(date) >= start && Date.parse(date) < end;
  const since = new Date(start).toISOString();
  for (const repo of new Set(d.repositories)) {
    if (includes(d.excluded_repositories, repo)) continue;
    const root = "repos/" + repo;
    const authors = new Map<string, string>();
    for (const path of ["/releases", "/issues?state=all&since=" + since]) {
      for await (const a of pages(api, root + path)) {
        const author = a.user?.login ?? a.author?.login ?? "";
        const labels = a.labels?.map((l) => l.name.toLowerCase()) ?? [];
        const title = (a.title || a.name || a.tag_name || "")
          .replace(/\s+/g, " ")
          .trim();
        if (
          !title ||
          a.draft ||
          /\[bot\]$/i.test(author) ||
          a.user?.type === "Bot" ||
          includes(d.excluded_authors, author) ||
          labels.some((l) => includes(d.excluded_labels, l)) ||
          /^(?:chore\(deps[^)]*\)|bump .+ from .+ to |update .+ dependenc)/i.test(
            title,
          )
        )
          continue;
        if (!a.html_url.startsWith("https://github.com/")) continue;
        function add(kind: Kind, date?: string) {
          const key = (a.pull_request ? "merge" : kind) + ":" + a.id;
          if (
            !inRange(date) ||
            seen.has(key) ||
            includes(d.excluded_events, kind) ||
            (a.pull_request && includes(d.excluded_events, "pull"))
          )
            return;
          seen.add(key);
          events.push({
            section: kind,
            key,
            line:
              "- [" +
              escapeMarkdown(title.slice(0, 110)) +
              "](" +
              a.html_url +
              ")",
          });
          if (a.pull_request && /^[\w-]+$/.test(author))
            authors.set(author, a.html_url);
        }
        if (path.startsWith("/releases")) add("release", a.published_at);
        else if (a.pull_request) {
          const category = labels.join(" ") + " " + title;
          const kind =
            /\b(docs?|documentation)\b/i.test(category) || /-docs$/i.test(repo)
              ? "docs"
              : /\b(fix|bug|bugfix)\b/i.test(category)
                ? "fix"
                : /\b(feat|feature|enhancement)\b/i.test(category)
                  ? "feature"
                  : "pull";
          add(kind, a.pull_request.merged_at);
        } else {
          add("opened", a.created_at);
          add("closed", a.closed_at);
        }
      }
    }
    if (!includes(d.excluded_events, "contributor")) {
      for (const [author, url] of authors) {
        const key =
          "contributor:" + repo.toLowerCase() + ":" + author.toLowerCase();
        if (seen.has(key)) continue;
        const query = encodeURIComponent(
          "repo:" +
            repo +
            " is:pr is:merged author:" +
            author +
            " merged:<" +
            since,
        );
        // Cache completed searches so a rate-limited retry can resume with the next author.
        const lookup = "prior:" + hash(query);
        const prior = db.read<boolean | null>(lookup, null);
        if (prior === null) {
          const count = await api.request<{
            total_count: number;
            incomplete_results: boolean;
          }>("search/issues?per_page=1&q=" + query);
          if (count.incomplete_results || !Number.isInteger(count.total_count))
            continue;
          db.write(lookup, count.total_count > 0);
        }
        if (!db.read(lookup, true)) {
          seen.add(key);
          events.push({
            section: "contributor",
            key,
            line: "- [" + author + "](" + url + ") in " + repo,
          });
        }
      }
    }
  }
  log("info", "community_digest", { id, count: events.length });
  if (!events.length && d.skip_empty) return null;
  let body =
    "<t:" +
    Math.floor(start / 1000) +
    ":f> – <t:" +
    Math.floor(end / 1000) +
    ":f>";
  const keys: string[] = [];
  for (const [kind, name] of Object.entries(headings)) {
    let first = true;
    for (const e of events.filter((e) => e.section === kind)) {
      const part = (first ? "\n\n**" + name + "**" : "") + "\n" + e.line;
      if (body.length + part.length > 3900) continue;
      body += part;
      first = false;
      keys.push(e.key);
    }
  }
  body += "\n\n**🔗 Useful Links**\n" + project.website + " · " + project.docs;
  return {
    id,
    channel,
    body,
    series: "weekly",
    asset: brand.asset ?? undefined,
    enabled: true,
    priority: 100,
    format: "embed",
    at: end,
    hash: hash(body),
    events: keys,
  };
}
