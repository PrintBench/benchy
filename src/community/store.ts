import type { RoadmapState } from "./roadmap.js";
import type { DatabaseSync } from "node:sqlite";
import { UserError } from "../discord.js";
import { hash, midnight, type Post, type Settings } from "./content.js";

export type Row = {
  id: string;
  status:
    | "scheduled"
    | "publishing"
    | "uncertain"
    | "failed"
    | "published"
    | "skipped";
  at: number | null;
  attempts: number;
  last: number;
  retry: number | null;
  error: string | null;
  channel: string | null;
  message: string | null;
  published: number | null;
  // 0 manual, 1 automatic, 2 automatic at an exact time outside the pacing limits.
  automatic: number | null;
  events: string;
};
export type Item = { post: Post; row?: Row; at: number };
export type Snapshot = {
  welcome?: import("./welcome.js").Welcome;
  posts: Post[];
  errors: string[];
  revision: string;
  synced: number;
  config: string;
};
export type FileEntry = { path: string; sha: string; data: Uint8Array };

export class CommunityStore {
  constructor(
    private db: DatabaseSync,
    readonly guild: string,
    private transaction: <T>(work: () => T) => T,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS community_state (
        guild TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(guild, name)
      );
      CREATE TABLE IF NOT EXISTS community_files (
        guild TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY(guild, path)
      );
      CREATE TABLE IF NOT EXISTS community_history (
        guild TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL,
        at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, last INTEGER NOT NULL,
        retry INTEGER, error TEXT, channel TEXT, message TEXT, published INTEGER,
        automatic INTEGER, events TEXT NOT NULL DEFAULT '[]', hash TEXT,
        series TEXT, scheduled INTEGER, PRIMARY KEY(guild, id)
      );
      CREATE TABLE IF NOT EXISTS community_audit (
        guild TEXT NOT NULL, time INTEGER NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, detail TEXT NOT NULL
      );
    `);
  }
  read<T>(name: string, fallback: T): T {
    const row = this.db
      .prepare("SELECT value FROM community_state WHERE guild=? AND name=?")
      .get(this.guild, name);
    return row ? JSON.parse(String(row.value)) : fallback;
  }
  write(name: string, value: unknown) {
    this.db
      .prepare("INSERT OR REPLACE INTO community_state VALUES(?,?,?)")
      .run(this.guild, name, JSON.stringify(value));
  }
  audit(actor: string, action: string, detail = "") {
    this.db
      .prepare("INSERT INTO community_audit VALUES(?,?,?,?,?)")
      .run(this.guild, Date.now(), actor, action, detail);
  }
  roadmap() {
    return this.read<RoadmapState>("roadmap", {
      synced: 0,
      seen: [],
      queue: [],
    });
  }
  updateRoadmap<T>(work: (state: RoadmapState) => T) {
    return this.transaction(() => {
      const state = this.roadmap();
      const previous = JSON.stringify(state);
      const result = work(state);
      if (previous !== JSON.stringify(state)) this.write("roadmap", state);
      return result;
    });
  }
  snapshot() {
    return this.read<Snapshot>("snapshot", {
      posts: [],
      errors: [],
      revision: "",
      synced: 0,
      config: "",
    });
  }
  hasFile(path: string) {
    return !!this.db
      .prepare("SELECT 1 FROM community_files WHERE guild=? AND path=?")
      .get(this.guild, path);
  }
  file(path: string) {
    return this.db
      .prepare("SELECT * FROM community_files WHERE guild=? AND path=?")
      .get(this.guild, path) as FileEntry | undefined;
  }
  initializePause(paused: boolean) {
    this.db
      .prepare("INSERT OR IGNORE INTO community_state VALUES(?, 'paused', ?)")
      .run(this.guild, JSON.stringify(paused));
  }
  refresh(snapshot: Snapshot, previous: number, files?: FileEntry[]) {
    this.transaction(() => {
      if (this.snapshot().synced !== previous)
        throw new UserError("Another sync finished first");
      if (files) this.replaceFiles(files);
      this.write("snapshot", snapshot);
      this.write("syncError", "");
    });
  }
  private replaceFiles(files: FileEntry[]) {
    const paths = new Set(files.map((f) => f.path));
    for (const row of this.db
      .prepare("SELECT path FROM community_files WHERE guild=?")
      .all(this.guild)) {
      if (!paths.has(String(row.path)))
        this.db
          .prepare("DELETE FROM community_files WHERE guild=? AND path=?")
          .run(this.guild, row.path);
    }
    for (const f of files)
      this.db
        .prepare(
          "INSERT INTO community_files VALUES(?,?,?,?) ON CONFLICT(guild,path) DO UPDATE SET sha=excluded.sha,data=excluded.data WHERE sha<>excluded.sha",
        )
        .run(this.guild, f.path, f.sha, f.data);
  }
  history() {
    return this.db
      .prepare(
        "SELECT * FROM community_history WHERE guild=? ORDER BY last DESC",
      )
      .all(this.guild) as Row[];
  }
  row(id: string) {
    return this.db
      .prepare("SELECT * FROM community_history WHERE guild=? AND id=?")
      .get(this.guild, id) as Row | undefined;
  }
  items() {
    const rows = new Map(this.history().map((r) => [r.id, r]));
    const posts = this.snapshot().posts;
    const roadmap = this.roadmap().current;
    if (roadmap) posts.push(roadmap);
    for (const row of this.db
      .prepare(
        "SELECT value FROM community_state WHERE guild=? AND name LIKE 'weekly:%'",
      )
      .all(this.guild)) {
      const digest = JSON.parse(String(row.value));
      if (digest) posts.push(digest);
    }
    return posts
      .map((post) => {
        const row = rows.get(post.id);
        return { post, row, at: row?.at ?? post.at };
      })
      .sort(
        (a, b) =>
          a.at - b.at ||
          b.post.priority - a.post.priority ||
          a.post.id.localeCompare(b.post.id),
      );
  }
  change(id: string, action: "skip" | "reschedule" | "absent", at?: number) {
    this.transaction(() => {
      const row = this.row(id);
      if (action === "absent") {
        if (row?.status !== "uncertain")
          throw new UserError("Outcome is not uncertain");
        this.db
          .prepare(
            "UPDATE community_history SET status='failed',error='Confirmed absent',retry=NULL WHERE guild=? AND id=?",
          )
          .run(this.guild, id);
        return;
      }
      if (row && ["published", "publishing", "uncertain"].includes(row.status))
        throw new UserError("Cannot change a sent or unresolved post");
      const item = this.items().find((i) => i.post.id === id);
      if (!item) throw new UserError("Unknown post");
      if (at !== undefined && at >= (item.post.expires ?? Infinity))
        throw new UserError("Date is after expiry");
      this.db
        .prepare(
          `INSERT INTO community_history(guild,id,status,at,last) VALUES(?,?,?,?,?)
           ON CONFLICT(guild,id) DO UPDATE SET status=excluded.status, at=excluded.at,
             last=excluded.last, error=NULL, retry=NULL, attempts=0`,
        )
        .run(
          this.guild,
          id,
          action === "skip" ? "skipped" : "scheduled",
          at ?? null,
          Date.now(),
        );
    });
  }
  // Posts due before today have their own daily limit, so a post catching up
  // never takes the slot of one due today. The minimum interval covers both.
  limited(c: Settings, now: number, at: number) {
    const s = c.scheduling;
    const today = midnight(now, c);
    const { count, latest } = this.db
      .prepare(
        `SELECT count(CASE WHEN coalesce(published,last)>=?
                  AND (coalesce(scheduled,last)<?)=? THEN 1 END) count,
                max(coalesce(published,last)) latest
         FROM community_history
         WHERE guild=? AND id NOT LIKE 'roadmap:%' AND automatic=1 AND status IN ('published','publishing','uncertain')`,
      )
      .get(today, today, Number(at < today), this.guild)!;
    return (
      Number(count) >= s.max_posts_per_day ||
      (latest != null &&
        now - Number(latest) < s.min_interval_minutes * 60000) ||
      !!this.db
        .prepare(
          "SELECT 1 FROM community_history WHERE guild=? AND id NOT LIKE 'roadmap:%' AND automatic=1 AND status='publishing'",
        )
        .get(this.guild)
    );
  }
  claim(
    post: Post,
    c: Settings,
    now: number,
    mode: "auto" | "publish" | "retry",
  ) {
    // BEGIN IMMEDIATE serializes the final eligibility check and durable reservation
    // across connections. No SQLite transaction spans a network request.
    return this.transaction(() => {
      const current = this.items().find((i) => i.post.id === post.id);
      const auto = mode === "auto";
      const roadmap = post.id.startsWith("roadmap:");
      if (
        (!roadmap && this.snapshot().config !== hash(JSON.stringify(c))) ||
        !current ||
        current.post.hash !== post.hash ||
        !eligible(current, c, now, mode)
      )
        return false;
      if (
        auto &&
        (this.read("paused", false) ||
          (!roadmap && !post.timed && this.limited(c, now, current.at)))
      )
        return false;
      if (post.events) {
        const keys = new Set(post.events);
        if (
          this.history().some(
            (row) =>
              row.id !== post.id &&
              ["published", "publishing", "uncertain"].includes(row.status) &&
              JSON.parse(row.events).some((key: string) => keys.has(key)),
          )
        )
          throw new UserError(
            "Digest overlaps another delivery. Skip this stale digest.",
          );
      }
      this.db
        .prepare(
          `INSERT INTO community_history(
             guild,id,status,attempts,last,channel,automatic,events,hash,series,scheduled
           ) VALUES(?,?,'publishing',1,?,?,?,?,?,?,?)
           ON CONFLICT(guild,id) DO UPDATE SET
             status='publishing', attempts=attempts+1, last=excluded.last,
             channel=excluded.channel, automatic=excluded.automatic, events=excluded.events,
             hash=excluded.hash, series=excluded.series, scheduled=excluded.scheduled,
             error=NULL, retry=NULL`,
        )
        .run(
          this.guild,
          post.id,
          now,
          c.channels[post.channel],
          auto ? (post.timed ? 2 : 1) : 0,
          JSON.stringify(post.events ?? []),
          post.hash,
          post.series ?? null,
          current.at,
        );
      this.audit("bot", "attempt", post.id);
      return true;
    });
  }
  finish(
    id: string,
    last: number,
    status: "published" | "failed" | "uncertain",
    message: string | null,
    error: string | null = null,
    retry: number | null = null,
  ) {
    this.db
      .prepare(
        `UPDATE community_history SET status=?,message=?,published=?,error=?,retry=? WHERE guild=? AND id=? AND last=? AND status IN ('publishing','uncertain')`,
      )
      .run(
        status,
        message,
        message ? Date.now() : null,
        error,
        retry,
        this.guild,
        id,
        last,
      );
  }
}
export function eligible(
  { post, row, at }: Item,
  c: Settings,
  now: number,
  mode: "auto" | "publish" | "retry" = "auto",
) {
  if (
    !c.enabled ||
    !post.enabled ||
    (post.id.startsWith("roadmap:") &&
      (!c.roadmap.enabled || post.channel !== c.roadmap.channel)) ||
    (post.series && !c.series[post.series]?.enabled) ||
    !Object.hasOwn(c.channels, post.channel) ||
    now >= (post.expires ?? Infinity)
  )
    return false;
  if (mode === "retry")
    return row?.status === "failed" && (row.retry ?? 0) <= now;
  if (mode === "auto" && at > now) return false;
  if (row?.status === "failed")
    return (
      mode === "auto" &&
      !!row.automatic &&
      row.retry !== null &&
      row.retry <= now &&
      row.attempts < c.scheduling.max_attempts
    );
  return !row || row.status === "scheduled";
}
