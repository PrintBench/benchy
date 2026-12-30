import { maintainWelcome } from "./welcome.js";
import { Roadmap } from "./roadmap.js";
import type { Guild } from "discord.js";
import { discordStatus, UserError } from "../discord.js";
import { errorDetails, log } from "../log.js";
import {
  hash,
  localDate,
  midnight,
  weeklyAsset,
  type Post,
  type Settings,
} from "./content.js";
import { generate, period } from "./digest.js";
import { GitHub, GitHubAuthenticationError, sync } from "./provider.js";
import {
  backoff,
  destination,
  publish,
  recover,
  textDestination,
} from "./publisher.js";
import { eligible, type CommunityStore } from "./store.js";

export function explain(error: unknown) {
  return error instanceof UserError
    ? error.message
    : "Operation failed. Check Benchy logs and permissions.";
}
export class Engine {
  readonly roadmap: Roadmap;
  private syncing?: ReturnType<typeof sync>;
  constructor(
    readonly c: Settings,
    readonly db: CommunityStore,
    readonly api: GitHub,
    getRoadmap = fetch,
  ) {
    this.roadmap = new Roadmap(db, c, getRoadmap);
    db.initializePause(c.start_paused);
  }
  sync() {
    return (this.syncing ??= sync(this.api, this.db, this.c)
      .catch((error) => {
        this.db.write("syncError", explain(error));
        log("error", "community_sync_failed", {
          reason: explain(error),
          ...errorDetails(error),
        });
        throw error;
      })
      .finally(() => (this.syncing = undefined)));
  }
  private maintaining?: Promise<void>;
  greeting() {
    const snapshot = this.db.snapshot();
    if (snapshot.config === hash(JSON.stringify(this.c)))
      return snapshot.welcome?.greeting;
  }
  async syncAndMaintain(guild: Guild) {
    const result = await this.sync();
    if (this.maintaining) await this.maintaining;
    await (this.maintaining ??= maintainWelcome(guild, this.db, this.c).finally(
      () => (this.maintaining = undefined),
    ));
    return result;
  }
  async validate(guild: Guild) {
    const errors = [...this.db.snapshot().errors];
    if (this.c.roadmap.enabled && this.db.read("roadmapError", ""))
      errors.push(this.db.read("roadmapError", ""));
    const channels = { ...this.c.channels };
    if (this.db.snapshot().welcome)
      channels["welcome-and-rules"] = this.c.references["welcome-and-rules"];
    for (const [name, id] of Object.entries(channels)) {
      try {
        // The welcome message is edited in place, so it needs a text channel.
        await (name === "welcome-and-rules" ? textDestination : destination)(
          guild,
          id,
        );
      } catch (error) {
        errors.push(name + ": " + explain(error));
      }
    }
    for (const reason of errors)
      log("error", "community_validation", { reason });
    return errors;
  }
  private async ensureDigestAsset(name: string) {
    const path = "assets/" + name;
    const { db, c } = this;
    if (db.hasFile(path) && db.snapshot().config === hash(JSON.stringify(c)))
      return;
    const repo = c.repository;
    const location = repo.owner + "/" + repo.name + " on " + repo.branch;
    // Share a startup or manual sync already in progress. Only the configured
    // content repository supplies the image, regardless of the digest sources.
    const snapshot = await this.sync().catch((error) => {
      if (discordStatus(error) === 404 || discordStatus(error) === 403)
        throw new UserError(
          "GitHub HTTP " +
            discordStatus(error) +
            " while syncing " +
            location +
            ". Check the branch and COMMUNITY_GITHUB_TOKEN Contents read access to the content repository.",
        );
      throw error;
    });
    if (!db.hasFile(path))
      throw new UserError(
        snapshot.errors.find((reason) => reason.startsWith(path + ":")) ??
          "Could not cache " +
            path +
            " from " +
            location +
            ". Run /community validate.",
      );
  }
  async digest(now: number, save: boolean) {
    const { id } = period(this.c, now);
    const existing = this.db.read<Post | null>(id, null);
    const post = existing ?? (await generate(this.api, this.db, this.c, now));
    if (post) {
      // Saved digests retain their reporting period but follow current branding.
      post.asset = weeklyAsset(this.c);
      if (post.asset) await this.ensureDigestAsset(post.asset);
    }
    if (existing) return post;
    if (save) {
      // Another worker may have completed generation while GitHub was responding.
      const cached = this.db.read<Post | null>(id, null);
      if (cached) return cached;
      this.db.write(id, post);
      this.db.write("digestError", "");
    }
    return post;
  }
  async send(guild: Guild, post: Post, mode: "auto" | "publish" | "retry") {
    if (
      !post.id.startsWith("roadmap:") &&
      this.db.snapshot().config !== hash(JSON.stringify(this.c))
    )
      throw new UserError("Sync this configuration before publishing");
    return publish(guild, this.db, this.c, post, mode);
  }
  async refreshRoadmap(force = false) {
    if (!this.c.roadmap.enabled) return;
    this.roadmap.stage();
    await this.roadmap.refresh(force);
    return this.roadmap.stage();
  }
  async tick(guild: Guild) {
    const { db, c } = this;
    const now = Date.now();
    db.write("tick", now);
    const rows = db.history();
    const pending = db
      .items()
      .filter(
        ({ row, post }) =>
          post.enabled &&
          (post.expires ?? Infinity) > now &&
          (!row || row.status === "scheduled"),
      );
    log("info", "community_scheduler", {
      guild: guild.id,
      pending: pending.length,
      next: pending[0]?.at,
      lastSync: db.snapshot().synced,
      lastPublished: rows.reduce(
        (latest, r) => Math.max(latest, r.published ?? 0),
        0,
      ),
      uncertain: rows.filter((r) => r.status === "uncertain").length,
      paused: db.read("paused", false),
      published: rows.filter((r) => r.status === "published").length,
      failed: rows.filter((r) => r.status === "failed").length,
    });
    for (const row of rows) {
      if (row.status === "publishing" && row.last <= now - 120000) {
        db.finish(
          row.id,
          row.last,
          "uncertain",
          null,
          "Interrupted during delivery",
        );
        await recover(guild, db, row);
      }
    }
    if (c.enabled && c.roadmap.enabled) {
      try {
        const post = await this.refreshRoadmap();
        const item = post && db.items().find((i) => i.post.id === post.id);
        if (
          item &&
          !db.read("paused", false) &&
          eligible(item, c, Date.now())
        ) {
          await this.send(guild, item.post, "auto");
          this.roadmap.stage();
        }
      } catch (error) {
        log("error", "community_roadmap_delivery", {
          reason: explain(error),
          ...errorDetails(error),
        });
      }
    }
    if (
      !c.enabled ||
      db.read("paused", false) ||
      db.snapshot().config !== hash(JSON.stringify(c))
    )
      return;
    // Posts with an exact time skip the daily limit, spacing and digest hold.
    const timed = db
      .items()
      .find((item) => item.post.timed && eligible(item, c, now));
    if (timed) {
      await this.send(guild, timed.post, "auto");
      return;
    }
    const automatic = c.digest.enabled && c.series.weekly.enabled;
    let reserve = false;
    if (automatic) {
      const window = period(c, now);
      reserve = window.pending && c.scheduling.max_posts_per_day === 1;
      const failure = db.read("digestFailure", {
        id: "",
        attempts: 0,
        next: 0,
      });
      const first = db.read("firstDay", "");
      if (!first) db.write("firstDay", localDate(now, c).toString());
      const start =
        c.scheduling.start_date ?? (first || localDate(now, c).toString());
      if (
        // Manual commands and regular repository sync can confirm recovery.
        !this.api.authenticationFailed &&
        now >= this.api.retryAt &&
        localDate(window.end, c).toString() >= start &&
        db.read(window.id, undefined) === undefined &&
        (failure.id !== window.id ||
          (failure.next <= now && failure.attempts < c.scheduling.max_attempts))
      ) {
        try {
          await this.digest(now, true);
        } catch (error) {
          if (!(error instanceof GitHubAuthenticationError)) {
            const attempts =
              (failure.id === window.id ? failure.attempts : 0) + 1;
            db.write("digestFailure", {
              id: window.id,
              attempts,
              next: Math.max(this.api.retryAt, Date.now() + backoff(attempts)),
            });
          }
          db.write("digestError", explain(error));
          log("error", "community_digest_failed", {
            reason: explain(error),
            ...errorDetails(error),
          });
        }
      }
    }
    const due = db
      .items()
      .filter(
        (item) =>
          !item.post.id.startsWith("roadmap:") &&
          !item.post.timed &&
          eligible(item, c, now) &&
          (!item.post.events || automatic) &&
          !db.limited(c, now, item.at),
      );
    const digest = due.find((i) => i.post.events);
    if (!digest && reserve) return;
    // Posts due today go before any still catching up from earlier days.
    const today = midnight(now, c);
    const item = digest ?? due.find((i) => i.at >= today) ?? due[0];
    if (item) await this.send(guild, item.post, "auto");
  }
}
