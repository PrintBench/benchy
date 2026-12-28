import { parseWelcome, type Welcome } from "./welcome.js";
import { UserError, discordStatus } from "../discord.js";
import { log } from "../log.js";
import {
  hash,
  parsePost,
  weeklyAsset,
  type Post,
  type Settings,
} from "./content.js";
import { backoff, format } from "./publisher.js";
import type { CommunityStore, FileEntry } from "./store.js";

export class GitHubAuthenticationError extends UserError {
  readonly status = 401;
  constructor(hasToken: boolean) {
    super(
      hasToken
        ? "GitHub authentication failed (401). Check COMMUNITY_GITHUB_TOKEN for an expired, revoked or incorrectly copied token. Set the raw token without quotes or a Bearer prefix, then redeploy Benchy."
        : "GitHub authentication required (401). Set COMMUNITY_GITHUB_TOKEN in the runtime environment and redeploy Benchy.",
    );
  }
}

export class GitHub {
  private rejectedCredentials = false;
  get authenticationFailed() {
    return this.rejectedCredentials;
  }
  private until = 0;
  get retryAt() {
    return this.until;
  }
  private failures = 0;
  constructor(
    private token?: string,
    private get = fetch,
  ) {
    this.token = token?.trim();
  }
  async request<T>(path: string): Promise<T> {
    if (Date.now() < this.until)
      throw new UserError(
        "GitHub retry after " + new Date(this.until).toISOString(),
      );
    try {
      const response = await this.get("https://api.github.com/" + path, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "PrintBench-Benchy",
          ...(this.token ? { Authorization: "Bearer " + this.token } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 401) {
        this.rejectedCredentials = true;
        throw new GitHubAuthenticationError(Boolean(this.token));
      }
      if (!response.ok) {
        const retry = response.headers.get("retry-after");
        const reset =
          response.headers.get("x-ratelimit-remaining") === "0"
            ? Number(response.headers.get("x-ratelimit-reset")) * 1000
            : 0;
        this.until = Math.max(
          reset || 0,
          retry
            ? Number(retry) * 1000 + Date.now() || Date.parse(retry) || 0
            : 0,
        );
        throw Object.assign(new UserError("GitHub HTTP " + response.status), {
          status: response.status,
        });
      }
      const data = await response.json();
      this.rejectedCredentials = false;
      this.failures = 0;
      return data as T;
    } catch (error) {
      if (
        !(error instanceof GitHubAuthenticationError) &&
        discordStatus(error) !== 404
      )
        this.until = Math.max(
          this.until,
          Date.now() + backoff(++this.failures),
        );
      throw error;
    }
  }
}
type Entry = {
  path: string;
  type: string;
  mode: string;
  sha: string;
  size: number;
};
export function validImage(name: string, b: Buffer) {
  if (name.toLowerCase().endsWith(".png"))
    return (
      b.length >= 45 &&
      b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      b.toString("ascii", 12, 16) === "IHDR" &&
      b.toString("ascii", b.length - 8, b.length - 4) === "IEND"
    );
  if (/\.jpe?g$/i.test(name))
    return (
      b.length > 16 &&
      b.readUInt16BE() === 0xffd8 &&
      b.readUInt16BE(b.length - 2) === 0xffd9
    );
  return (
    b.length > 16 &&
    b.toString("ascii", 0, 4) === "RIFF" &&
    b.toString("ascii", 8, 12) === "WEBP"
  );
}
export async function sync(api: GitHub, db: CommunityStore, c: Settings) {
  const r = c.repository;
  const root = "repos/" + r.owner + "/" + r.name + "/git/";
  const previous = db.snapshot();
  const config = hash(JSON.stringify(c));
  if (!r.enabled) {
    const snapshot = {
      posts: [],
      errors: [],
      synced: Date.now(),
      revision: "",
      config,
    };
    db.refresh(snapshot, previous.synced, []);
    return snapshot;
  }
  const tree = await api.request<{
    sha: string;
    truncated: boolean;
    tree: Entry[];
  }>(root + "trees/" + encodeURIComponent(r.branch) + "?recursive=1");
  if (!tree.sha || !Array.isArray(tree.tree) || tree.truncated)
    throw new UserError("Incomplete GitHub tree");
  const weekly = weeklyAsset(c);
  // A matching tree does not guarantee that the local attachment survived.
  if (
    tree.sha === previous.revision &&
    config === previous.config &&
    // Snapshots saved before exact publish times existed must be parsed again.
    previous.posts.every((post) => post.timed !== undefined) &&
    (!weekly || db.hasFile("assets/" + weekly)) &&
    (!previous.welcome || db.hasFile("assets/" + previous.welcome.asset))
  ) {
    const snapshot = { ...previous, synced: Date.now() };
    db.refresh(snapshot, previous.synced);
    log("info", "community_sync", {
      revision: tree.sha,
      unchanged: true,
      count: snapshot.posts.length,
      errors: snapshot.errors.length,
    });
    return snapshot;
  }
  const errors: string[] = [];
  const files: FileEntry[] = [];
  const entries = tree.tree.filter(
    (e) =>
      e.type === "blob" &&
      e.mode.startsWith("100") &&
      /^[a-f\d]{40}$/.test(e.sha),
  );
  async function download(e: Entry, max: number) {
    if (!Number.isSafeInteger(e.size) || e.size > max || e.size < 1) {
      errors.push(e.path + ": invalid file size");
      return;
    }
    const cached = db.file(e.path);
    const data =
      cached?.sha === e.sha
        ? Buffer.from(cached.data)
        : Buffer.from(
            (await api.request<{ content: string }>(root + "blobs/" + e.sha))
              .content,
            "base64",
          );
    if (data.length !== e.size) throw new UserError("Incomplete GitHub blob");
    files.push({ path: e.path, sha: e.sha, data });
    return data;
  }
  let start: string | undefined;
  const schedule = entries.find((e) => e.path === "schedule.json");
  if (schedule && !c.scheduling.start_date) {
    const data = await download(schedule, 4096);
    try {
      const date = JSON.parse(data!.toString()).start_date;
      if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date))
        throw Error();
      start = date;
    } catch {
      errors.push("schedule.json: invalid start_date");
    }
  }
  const posts = new Map<string, Post>();
  const seen = new Set<string>();
  for (const e of entries.filter((e) => /^content\/.+\.md$/i.test(e.path))) {
    const bytes = await download(e, 65536);
    if (!bytes) continue;
    try {
      const post = parsePost(bytes.toString(), c, start);
      if (seen.has(post.id)) {
        posts.delete(post.id);
        throw new UserError("Duplicate id " + post.id);
      }
      seen.add(post.id);
      format(post, c, db.guild);
      posts.set(post.id, post);
    } catch (error) {
      errors.push(
        e.path +
          ": " +
          (error instanceof UserError
            ? error.message
            : "Invalid YAML or date (check DST)"),
      );
    }
  }
  // The starter posts and older deployments use the original Spotlight filename.
  const assets = new Map(
    entries.filter((e) => e.path.startsWith("assets/")).map((e) => [e.path, e]),
  );
  for (const post of posts.values()) {
    if (
      post.series !== "spotlight" ||
      !post.asset ||
      assets.has("assets/" + post.asset)
    )
      continue;
    const alternate =
      post.asset === "spotlight.png"
        ? "printbench-spotlight.png"
        : post.asset === "printbench-spotlight.png"
          ? "spotlight.png"
          : undefined;
    if (alternate && assets.has("assets/" + alternate)) post.asset = alternate;
  }
  const needed = new Set([...posts.values()].map((p) => p.asset));
  if (weekly) needed.add(weekly);
  let welcome: Welcome | undefined;
  const guide = entries.find((e) => e.path === "welcome.json");
  if (guide) {
    const data = await download(guide, 65536);
    if (data)
      try {
        welcome = parseWelcome(data.toString(), c);
        needed.add(welcome.asset);
      } catch (error) {
        errors.push(
          "welcome.json: " +
            (error instanceof UserError ? error.message : "Invalid JSON"),
        );
      }
  }
  for (const name of needed) {
    if (!name) continue;
    const path = "assets/" + name;
    const entry = assets.get(path);
    if (!entry)
      errors.push(
        path + ": not found in " + r.owner + "/" + r.name + " on " + r.branch,
      );
    const bytes = entry && (await download(entry, 10 * 1024 * 1024));
    if (!bytes || !validImage(name, bytes)) {
      if (welcome?.asset === name) welcome = undefined;
      if (bytes) {
        files.pop();
        errors.push(path + ": invalid image data for this file type");
      }
      for (const post of posts.values())
        if (post.asset === name) posts.delete(post.id);
    }
  }
  const snapshot = {
    posts: [...posts.values()],
    welcome,
    revision: tree.sha,
    errors,
    config,
    synced: Date.now(),
  };
  db.refresh(snapshot, previous.synced, files);
  for (const reason of errors) log("error", "community_validation", { reason });
  log("info", "community_sync", {
    revision: tree.sha,
    count: posts.size,
    errors: errors.length,
  });
  return snapshot;
}
