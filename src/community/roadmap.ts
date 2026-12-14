import { escapeMarkdown } from "discord.js";
import { decodeHTML } from "entities";
import { SaxesParser } from "saxes";
import { UserError } from "../discord.js";
import { embedColors } from "../embeds.js";
import { log, errorDetails } from "../log.js";
import { hash, type Post, type Settings } from "./content.js";
import { backoff } from "./publisher.js";
import type { CommunityStore } from "./store.js";

export const roadmapUrl = "https://printbench.app/roadmap/";
const feedUrl = roadmapUrl + "rss.xml";
type Entry = {
  guid: string;
  link: string;
  title: string;
  description: string;
  date?: number;
};
export type RoadmapState = {
  synced: number;
  etag?: string;
  seen: string[];
  queue: Entry[];
  current?: Post;
};
export function parseRoadmap(xml: string) {
  const parser = new SaxesParser();
  const entries: Entry[] = [];
  const stack: string[] = [];
  let item: Record<string, string> | undefined;
  let channel = false;
  parser.on("doctype", () => {
    throw new UserError("RSS document types are unsupported");
  });
  parser.on("opentag", (tag) => {
    stack.push(tag.name);
    if (stack.length > 16) throw new UserError("RSS nesting too deep");
    if (stack.join("/") === "rss/channel") channel = true;
    if (stack.join("/") === "rss/channel/item") item = Object.create(null);
  });
  function append(value: string) {
    if (item && stack.length === 4) {
      const key = stack[3];
      item[key] = (item[key] ?? "") + value;
    }
  }
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (item && stack.length === 3) {
      const link = item.link?.trim();
      const title = item.title?.trim();
      const guid = item.guid?.trim() || link;
      const date = Date.parse(item.pubDate);
      if (
        title &&
        guid &&
        /^https:\/\/printbench\.app\/roadmap\/#[-\w]{1,160}$/.test(link ?? "")
      ) {
        const description = decodeHTML(
          (item.description ?? "").replace(/<[^>]*>/g, " "),
        )
          .replace(/\s+/g, " ")
          .trim();
        entries.push({
          guid,
          link,
          title,
          description,
          date: Number.isFinite(date) ? date : undefined,
        });
      } else log("error", "community_roadmap_invalid_item");
      item = undefined;
    }
    stack.pop();
  });
  parser.write(xml).close();
  if (!channel) throw new UserError("Missing roadmap RSS channel");
  // The current feed has no pubDate and places newer releases first.
  entries.reverse();
  if (entries.every((e) => e.date !== undefined))
    entries.sort((a, b) => a.date! - b.date!);
  return entries;
}

function excerpt(value: string, max: number) {
  const text = escapeMarkdown(value);
  return text.length <= max
    ? text
    : text.slice(0, max - 1).replace(/[\\\uD800-\uDBFF]+$/u, "") + "…";
}
function batch(entries: Entry[], c: Settings, at: number): Post {
  const body = entries
    .map(
      (e) =>
        "**[" +
        excerpt(e.title, 180) +
        "](" +
        e.link +
        ")**\n" +
        excerpt(e.description, 390),
    )
    .join("\n\n");
  return {
    id:
      "roadmap:" +
      hash(JSON.stringify(entries.map((e) => e.guid))).slice(0, 20),
    title: "🗺️ PrintBench Roadmap",
    url: roadmapUrl,
    color: embedColors.printBench,
    body,
    channel: c.roadmap.channel,
    at,
    format: "embed",
    enabled: true,
    priority: 0,
    hash: hash(body),
  };
}

export class Roadmap {
  private running?: Promise<void>;
  private retryAt = 0;
  private failures = 0;
  constructor(
    private db: CommunityStore,
    private c: Settings,
    private get = fetch,
  ) {}
  refresh(force = false) {
    if (!this.c.roadmap.enabled) return;
    return (this.running ??= this.update(force)
      .catch((error) => {
        this.retryAt = Math.max(
          this.retryAt,
          Date.now() + backoff(++this.failures),
        );
        const reason =
          error instanceof UserError
            ? error.message
            : "Roadmap RSS unavailable or malformed";
        this.db.write("roadmapError", reason);
        log("error", "community_roadmap_failed", {
          reason,
          ...errorDetails(error),
        });
      })
      .finally(() => (this.running = undefined)));
  }
  private async update(force: boolean) {
    const state = this.db.roadmap();
    const now = Date.now();
    if (
      now < this.retryAt ||
      (!force &&
        state.synced &&
        now - state.synced < this.c.roadmap.poll_minutes * 60000)
    )
      return;
    const response = await this.get(feedUrl, {
      headers: state.etag ? { "If-None-Match": state.etag } : {},
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    let entries: Entry[] = [];
    if (response.status !== 304) {
      if (!response.ok || !response.body) {
        const retry = response.headers.get("retry-after");
        if (retry)
          this.retryAt = Number(retry) * 1000 + now || Date.parse(retry) || 0;
        throw new UserError("Roadmap HTTP " + response.status);
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 2_000_000) throw new UserError("Roadmap RSS exceeds 2 MB");
        chunks.push(chunk);
      }
      entries = parseRoadmap(Buffer.concat(chunks).toString());
    }
    this.db.updateRoadmap((current) => {
      if (current.synced !== state.synced) return;
      const seen = new Set(current.seen);
      for (const e of entries) {
        if (seen.has(e.guid)) continue;
        seen.add(e.guid);
        current.queue.push(e);
      }
      current.seen = [...seen];
      current.synced = Date.now();
      if (response.status !== 304)
        current.etag = response.headers.get("etag") ?? undefined;
      this.db.write("roadmapError", "");
      log("info", "community_roadmap_sync", {
        known: seen.size,
        queued: current.queue.length,
      });
    });
    this.failures = 0;
  }
  // Keep the current batch stable across polls, failed sends and restarts.
  stage() {
    const { db, c } = this;
    if (!c.roadmap.enabled) return;
    return db.updateRoadmap((state) => {
      const post = state.current;
      const row = post && db.row(post.id);
      if (post && row?.status !== "published" && row?.status !== "skipped") {
        post.channel = c.roadmap.channel;
        return post;
      }
      if (!state.queue.length) {
        state.current = undefined;
        return;
      }
      const entries = state.queue.splice(0, c.roadmap.batch_size);
      // Once caught up, the next new entry is ready on discovery.
      const at = row?.published
        ? row.published + c.roadmap.backlog_interval_minutes * 60000
        : Date.now();
      return (state.current = batch(entries, c, at));
    });
  }
}
