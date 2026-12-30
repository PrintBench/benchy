import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChannelType,
  Collection,
  type APIEmbed,
  type Guild,
  type ChatInputCommandInteraction,
  type MessageCreateOptions,
} from "discord.js";
import { Store } from "../src/store.js";
import {
  parsePost,
  settings,
  hash,
  localTime,
  type Settings,
} from "../src/community/content.js";
import { eligible } from "../src/community/store.js";
import { Engine } from "../src/community/engine.js";
import { GitHub } from "../src/community/provider.js";
import { generate, period } from "../src/community/digest.js";
import {
  destination,
  format,
  payload,
  postName,
} from "../src/community/publisher.js";
import {
  communityInteraction,
  communityCommand,
} from "../src/community/commands.js";
import { repositoryAnnouncements } from "../src/community/announcements.js";

const guildId = "111111111111111111";
const channel = "222222222222222222";
const role = "333333333333333333";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
function config(extra: object = {}) {
  return settings(
    JSON.stringify({
      enabled: true,
      channels: { general: channel },
      series: { weekly: { asset: null } },
      ...extra,
    }),
  );
}
function md(id = "001", fields = "day: 0", body = "Hello @everyone") {
  return (
    '---\nid: "' + id + '"\nchannel: general\n' + fields + "\n---\n" + body
  );
}
function source(
  files: Record<string, string | Buffer> = { "content/general/001.md": md() },
) {
  const data: Record<string, string | Buffer> = {
    "schedule.json": '{"start_date":"2020-01-01"}',
    ...files,
  };
  const requests: string[] = [];
  const api = new GitHub("test-token", async (url, init) => {
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer test-token",
    );
    const path = String(url);
    requests.push(path);
    const tree = Object.entries(data).map(([path, value]) => ({
      path,
      type: "blob",
      mode: "100644",
      size: Buffer.byteLength(value),
      sha: hash(Buffer.from(value).toString("base64")).slice(0, 40),
    }));
    if (path.endsWith("/trees/main?recursive=1"))
      return Response.json({ tree, sha: hash(JSON.stringify(tree)) });
    const file = tree.find((e) => path.endsWith("/blobs/" + e.sha));
    assert.ok(file);
    return Response.json({
      content: Buffer.from(data[file.path]).toString("base64"),
    });
  });
  return { api, data, requests };
}
function discord(
  send: (opts: MessageCreateOptions) => unknown = () => ({ id: "sent" }),
  allowed = true,
) {
  const messages = new Collection<string, unknown>();
  const guild = {
    id: guildId,
    client: { user: { id: "bot" } },
    members: { me: {} },
    channels: {
      fetch: async (id: string) => {
        assert.equal(id, channel);
        return {
          type: ChannelType.GuildText,
          id,
          permissionsFor: () => ({ has: () => allowed }),
          send,
          messages: { fetch: async () => messages },
        };
      },
    },
  };
  return { guild: guild as unknown as Guild, messages };
}
async function setup(
  c: Settings = config(),
  files?: Record<string, string | Buffer>,
  directory = ":memory:",
) {
  const store = new Store(directory);
  const db = store.community(guildId);
  const repo = source(files);
  const engine = new Engine(c, db, repo.api);
  await engine.sync();
  return { store, db, engine, repo };
}
test("day 0, calendar arithmetic, DST gaps and folds, explicit UTC offsets", () => {
  const c = config();
  assert.equal(
    parsePost(md(), c, "2026-03-28").at,
    Date.parse("2026-03-28T12:00Z"),
  );
  assert.equal(
    parsePost(md("a", "day: 1"), c, "2026-03-28").at,
    Date.parse("2026-03-29T11:00Z"),
  );
  assert.equal(
    parsePost(md("a", "publish_at: 2026-03-29T12:00:00+01:00"), c).at,
    Date.parse("2026-03-29T11:00Z"),
  );
  for (const date of ["2026-03-29", "2026-10-25"])
    assert.throws(() => localTime(date, "01:30", "Europe/London"));
  for (const fields of [
    "",
    "day: -1",
    "day: 1\npublish_at: 2026-03-29T12:00:00Z",
    "day: 0\nasset: ../x.png",
    'day: 0\nmention_role: "' + role + '"',
    "day: 1\nday: 2",
    "day: !!js/function evil",
    "publish_at: 2026-02-30T12:00:00Z",
    "day: 0\nseries: unknown",
    "day: 0\ntitle: &t abc\ntags: [*t]",
  ])
    assert.throws(() => parsePost(md("a", fields), c, "2026-01-01"));
});
test("series overrides, approved pings and Discord limits", () => {
  const c = config({
    series: {
      sample: {
        name: "Sample",
        channel: "general",
        color: 12,
        asset: "banner.png",
        time: "10:30",
      },
    },
    mention_roles: [role],
  });
  const post = parsePost(
    md(
      "a",
      'day: 0\nseries: sample\nasset: null\nmention_role: "' + role + '"',
    ),
    c,
    "2026-12-01",
  );
  assert.equal(post.asset, undefined);
  assert.equal(post.at, Date.parse("2026-12-01T10:30Z"));
  const body = format(post, c, guildId);
  assert.deepEqual(body.allowedMentions, {
    parse: [],
    roles: [role],
    repliedUser: false,
  });
  assert.equal(body.content, "<@&" + role + ">");
  assert.equal((body.embeds?.[0] as APIEmbed).color, 12);
  assert.throws(
    () => format({ ...post, body: "a".repeat(4097) }, c, guildId),
    /4,096/,
  );
});
test("sync isolates bad files and duplicate IDs, fetches changes and drops deleted assets", async () => {
  const { engine, db, repo } = await setup(config(), {
    "content/a.md": md("a", "day: 1\nseries: labs"),
    "assets/labs.png": png,
    "content/b.md": md("b"),
    "content/c.md": md("b"),
    "content/bad.md": "---",
    "content/d.md": md("d", "day: 1\nenabled: false"),
  });
  assert.equal(db.snapshot().errors.length, 2);
  assert.deepEqual(
    db.items().map((i) => i.post.id),
    ["a", "d"],
  );
  assert.equal(db.items()[1].post.enabled, false);
  const count = repo.requests.length;
  await engine.sync();
  assert.equal(repo.requests.length, count + 1);
  const body = payload(db.items()[0].post, engine.c, db);
  assert.equal(
    (body.embeds?.[0] as APIEmbed).image?.url,
    "attachment://labs.png",
  );
  assert.equal(body.files?.length, 1);
  let sent = false;
  await engine.tick(
    discord((opts) => {
      assert.deepEqual(opts.files, body.files);
      sent = true;
      return { id: "discord" };
    }).guild,
  );
  assert.ok(sent);
  delete repo.data["content/d.md"];
  repo.data["assets/labs.png"] = "broken";
  await engine.sync();
  assert.equal(db.items().length, 0);
  assert.equal(db.file("assets/labs.png"), undefined);
});
test("GitHub outage preserves cache, honours retry-after and allows scheduled delivery", async () => {
  const { db, engine } = await setup();
  let calls = 0;
  const offline = new Engine(
    engine.c,
    db,
    new GitHub(undefined, async () => {
      calls++;
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "3600" },
      });
    }),
  );
  await assert.rejects(offline.sync(), /429/);
  await assert.rejects(offline.sync(), /retry after/);
  assert.equal(calls, 1);
  await offline.tick(discord().guild);
  assert.equal(db.row("001")?.status, "published");
});
test("two SQLite connections enforce a single claim, daily limits and immutable published IDs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "community-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db, engine, store, repo } = await setup(
    config(),
    { "content/a.md": md(), "content/b.md": md("002") },
    dir,
  );
  const second = new Store(dir);
  const other = new Engine(engine.c, second.community(guildId), repo.api);
  let sends = 0;
  const { guild } = discord((opts) => {
    sends++;
    assert.deepEqual(opts.allowedMentions?.parse, []);
    return { id: "sent" };
  });
  await Promise.all([engine.tick(guild), other.tick(guild)]);
  assert.equal(sends, 1);
  assert.equal(db.row("001")?.message, "sent");
  assert.equal(db.row("002"), undefined);
  store.close();
  repo.data["content/a.md"] = md("001", "day: 0", "changed");
  await other.sync();
  await assert.rejects(
    other.send(guild, other.db.items()[0].post, "publish"),
    /ineligible/,
  );
  assert.equal(second.community("different").items().length, 0);
  second.close();
});
test("restart after Discord accepts but SQLite closes during send reconciles the marker", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "community-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { engine, store, repo } = await setup(config(), undefined, dir);
  let sends = 0;
  const { guild, messages } = discord((opts) => {
    sends++;
    messages.set("existing", {
      id: "existing",
      author: { id: "bot" },
      content: opts.content ?? "",
      embeds: opts.embeds ?? [],
    });
    store.close();
    return { id: "existing" };
  });
  await assert.rejects(engine.tick(guild));
  const reopened = new Store(dir);
  const db = reopened.community(guildId);
  assert.equal(db.row("001")?.status, "publishing");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 130000 });
  await new Engine(engine.c, db, repo.api).tick(guild);
  assert.equal(db.row("001")?.message, "existing");
  assert.equal(sends, 1);
  reopened.close();
});
test("timeouts stay uncertain and block automatic and manual retries", async () => {
  const { engine, db } = await setup();
  const { guild } = discord(() => {
    throw new Error("timeout");
  });
  await assert.rejects(engine.tick(guild), /uncertain/);
  assert.equal(db.row("001")?.status, "uncertain");
  await engine.tick(guild);
  await assert.rejects(
    engine.send(guild, db.items()[0].post, "retry"),
    /ineligible/,
  );
  assert.equal(db.row("001")?.attempts, 1);
});
test("channel permissions, rate limiting, expiry and max attempts", async () => {
  await assert.rejects(
    destination(discord(undefined, false).guild, channel),
    /permissions/,
  );
  const { db, engine } = await setup();
  const now = Date.now();
  const { guild } = discord(() => {
    throw { status: 429, rawError: { retry_after: 600 } };
  });
  await assert.rejects(engine.tick(guild), /429/);
  const item = db.items()[0];
  assert.ok(item.row!.retry! >= now + 600000);
  assert.equal(eligible(item, engine.c, now + 300000), false);
  assert.equal(eligible(item, engine.c, now + 700000), true);
  assert.equal(
    eligible(
      item,
      { ...engine.c, scheduling: { ...engine.c.scheduling, max_attempts: 1 } },
      now + 700000,
    ),
    false,
  );
  assert.equal(
    eligible(
      { ...item, post: { ...item.post, expires: now } },
      engine.c,
      now + 700000,
    ),
    false,
  );
});
test("community commands enforce permissions, confirmation and persistent queue controls", async () => {
  assert.equal(communityCommand.name, "community");
  const { engine, db } = await setup();
  const { guild } = discord();
  async function run(name: string, allowed = true, confirm = true) {
    let result = "";
    const i = {
      guildId,
      user: { id: "admin" },
      isAutocomplete: () => false,
      memberPermissions: { has: () => allowed },
      deferReply: async () => {},
      editReply: async (body: {
        content?: string;
        embeds?: { description?: string }[];
      }) => {
        result = body.content ?? body.embeds?.[0]?.description ?? "";
      },
      options: {
        getSubcommand: () => name,
        getSubcommandGroup: () => null,
        getString: (key: string) =>
          key === "id" ? "001" : "2035-01-01T12:00:00Z",
        getBoolean: () => confirm,
        getInteger: () => null,
      },
    };
    await communityInteraction(
      i as unknown as ChatInputCommandInteraction,
      guild,
      engine,
    );
    return result;
  }
  assert.match(await run("publish", false), /Manage Server/);
  assert.match(await run("publish", true, false), /confirm/);
  assert.match(await run("preview"), /Hello/);
  await run("pause");
  await engine.tick(guild);
  assert.equal(db.row("001"), undefined);
  await run("resume");
  await run("skip");
  assert.equal(db.row("001")?.status, "skipped");
  await run("reschedule");
  assert.equal(db.items()[0].at, Date.parse("2035-01-01T12:00Z"));
  assert.match(await run("publish"), /Published/);
  assert.match(await run("publish"), /ineligible/);
});
test("weekly digest filters bot and label noise, links merged work and deduplicates overlapping periods", async () => {
  const c = config({
    digest: {
      enabled: true,
      repositories: ["PrintBench/app"],
      period_days: 14,
    },
  });
  const { db } = await setup(c);
  const now = Date.parse("2026-12-13T18:00Z");
  const date = "2026-12-12T12:00Z";
  const item = {
    id: 1,
    html_url: "https://github.com/PrintBench/app/pull/1",
    title: "feat: library",
    user: { login: "alex" },
    pull_request: { merged_at: date },
  };
  const api = new GitHub(undefined, async (url) =>
    Response.json(
      String(url).includes("search/")
        ? { total_count: 0, incomplete_results: false }
        : String(url).includes("releases")
          ? [
              {
                id: 4,
                tag_name: "v1",
                published_at: date,
                html_url: "https://github.com/PrintBench/app/releases/tag/v1",
              },
            ]
          : [
              item,
              item,
              {
                ...item,
                id: 2,
                user: { login: "dependabot[bot]" },
                title: "noise",
              },
              {
                ...item,
                id: 3,
                title: "noise",
                labels: [{ name: "dependencies" }],
              },
              {
                ...item,
                id: 5,
                pull_request: undefined,
                title: "issue",
                created_at: date,
                closed_at: date,
              },
            ],
    ),
  );
  const engine = new Engine(c, db, api);
  const post = await engine.digest(now, true);
  assert.ok(post);
  assert.equal(post.id, period(c, now).id);
  assert.equal(post.events?.length, 5);
  assert.match(post.body, /New Features/);
  assert.match(post.body, /First merged/);
  assert.match(post.body, /releases\/tag\/v1/);
  assert.doesNotMatch(post.body, /noise/);
  assert.equal(
    parsePost(md("005", "day: 6\nasset: weekly.png"), c, "2026-12-07").enabled,
    false,
  );
  await engine.send(discord().guild, post, "publish");
  assert.equal(await generate(api, db, c, now + 7 * 86400000), null);
});

test("initial pause persists, Sunday reserves the automatic slot and the digest fires once at London 18:00", async (t) => {
  const noon = Date.parse("2026-07-05T11:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: noon });
  const c = config({
    start_paused: true,
    digest: { enabled: true, repositories: ["PrintBench/app"] },
  });
  const { db } = await setup(c);
  const sends: MessageCreateOptions[] = [];
  const { guild } = discord((body) => {
    sends.push(body);
    return { id: "published" };
  });
  const api = new GitHub(undefined, async (url) =>
    Response.json(
      String(url).includes("releases")
        ? [
            {
              id: 1,
              tag_name: "v2",
              published_at: "2026-07-04T00:00Z",
              html_url: "https://github.com/PrintBench/app/releases/tag/v2",
            },
          ]
        : [],
    ),
  );
  const engine = new Engine(c, db, api);
  assert.equal(db.read("paused", false), true);
  db.write("paused", false);
  await new Engine(c, db, api).tick(guild);
  assert.equal(sends.length, 0);
  t.mock.timers.tick(6 * 3600000);
  await engine.tick(guild);
  await engine.tick(guild);
  assert.equal(sends.length, 1);
  assert.match((sends[0].embeds?.[0] as APIEmbed).description!, /v2/);
  assert.equal(db.row("001"), undefined);
  t.mock.timers.tick(24 * 3600000);
  await engine.tick(guild);
  assert.equal(db.row("001")?.status, "published");
});

test("publish_at posts go out on time without using the daily limit or spacing", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-25T12:00Z"),
  });
  const { engine, db } = await setup(config(), {
    "schedule.json": '{"start_date":"2026-12-25"}',
    "content/a.md": md("001", "day: 0"),
    "content/b.md": md("002", "day: 0"),
    "content/c.md": md("003", "publish_at: 2026-12-25T12:30:00Z"),
    "content/d.md": md("004", "publish_at: 2026-12-26T11:59:00Z"),
  });
  const { guild } = discord();
  await engine.tick(guild);
  assert.equal(db.row("001")?.status, "published");
  t.mock.timers.tick(29 * 60000);
  await engine.tick(guild);
  assert.equal(db.row("003"), undefined);
  t.mock.timers.tick(60000);
  await engine.tick(guild);
  assert.equal(db.row("003")?.status, "published");
  // The daily limit still holds back the second day post.
  await engine.tick(guild);
  assert.equal(db.row("002"), undefined);
  t.mock.timers.setTime(Date.parse("2026-12-26T11:59Z"));
  // A due publish_at post goes first and leaves the day's slot free.
  await engine.tick(guild);
  assert.equal(db.row("004")?.status, "published");
  assert.equal(db.row("002"), undefined);
  await engine.tick(guild);
  assert.equal(db.row("002")?.status, "published");
});

test("late day posts catch up without delaying posts due today", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-28T12:00Z"),
  });
  const { engine, db } = await setup(config(), {
    "schedule.json": '{"start_date":"2026-12-28"}',
    "content/a.md": md("001", "day: 0"),
    "content/b.md": md("002", "day: 0"),
    "content/c.md": md("003", "day: 0"),
    "content/d.md": md("004", "day: 1"),
    "content/e.md": md("005", "day: 2"),
  });
  const { guild } = discord();
  const sent = () =>
    db
      .history()
      .filter((r) => r.status === "published")
      .map((r) => r.id)
      .sort();
  const at = async (time: string) => {
    t.mock.timers.setTime(Date.parse(time));
    await engine.tick(guild);
    return sent();
  };
  assert.deepEqual(await at("2026-12-28T12:00Z"), ["001"]);
  assert.deepEqual(await at("2026-12-28T23:59Z"), ["001"]);
  // One late post a day, leaving the slot for the post due at noon.
  assert.deepEqual(await at("2026-12-29T00:00Z"), ["001", "002"]);
  assert.deepEqual(await at("2026-12-29T11:59Z"), ["001", "002"]);
  assert.deepEqual(await at("2026-12-29T12:00Z"), ["001", "002", "004"]);
  assert.deepEqual(await at("2026-12-29T23:59Z"), ["001", "002", "004"]);
  // After an outage, the post due today goes first and spacing still applies.
  const caught = ["001", "002", "004", "005"];
  assert.deepEqual(await at("2026-12-30T12:00Z"), caught);
  assert.deepEqual(await at("2026-12-30T15:59Z"), caught);
  assert.deepEqual(await at("2026-12-30T16:00Z"), [
    "001",
    "002",
    "003",
    "004",
    "005",
  ]);
});

test("a post held over digest day follows the digest and leaves Monday on time", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-26T12:00Z"),
  });
  const { engine, db } = await setup(
    config({ digest: { enabled: true, repositories: ["PrintBench/app"] } }),
    {
      "schedule.json": '{"start_date":"2026-12-26"}',
      "content/a.md": md("001", "day: 0"),
      "content/b.md": md("002", "day: 0"),
      "content/c.md": md("003", "day: 2"),
    },
  );
  const digest = "weekly:test";
  engine.digest = async () => null;
  const { guild } = discord();
  const at = async (time: string) => {
    t.mock.timers.setTime(Date.parse(time));
    await engine.tick(guild);
  };
  await at("2026-12-26T12:00Z");
  assert.equal(db.row("001")?.status, "published");
  await at("2026-12-27T00:00Z");
  assert.equal(db.row("002"), undefined);
  db.write(digest, {
    ...db.items()[0].post,
    id: digest,
    at: Date.parse("2026-12-27T18:00Z"),
    events: ["test"],
  });
  await at("2026-12-27T18:00Z");
  assert.equal(db.row(digest)?.status, "published");
  assert.equal(db.row("002"), undefined);
  await at("2026-12-27T22:00Z");
  assert.equal(db.row("002")?.status, "published");
  await at("2026-12-28T12:00Z");
  assert.equal(db.row("003")?.status, "published");
});

test("publish_at posts ignore the digest hold but respect pause", async (t) => {
  // Sunday, before the 18:00 digest.
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-27T12:00Z"),
  });
  const { engine, db } = await setup(
    config({ digest: { enabled: true, repositories: ["PrintBench/app"] } }),
    {
      "schedule.json": '{"start_date":"2026-12-27"}',
      "content/a.md": md("001", "day: 0"),
      "content/b.md": md("002", "publish_at: 2026-12-27T12:00:00Z"),
    },
  );
  // Only the hold is under test, so do not generate last week's digest.
  engine.digest = async () => null;
  const { guild } = discord();
  db.write("paused", true);
  await engine.tick(guild);
  assert.equal(db.row("002"), undefined);
  db.write("paused", false);
  await engine.tick(guild);
  assert.equal(db.row("002")?.status, "published");
  await engine.tick(guild);
  assert.equal(db.row("001"), undefined);
});

test("a rate-limited publish_at post retries automatically", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-25T12:00Z"),
  });
  const { engine, db } = await setup(config(), {
    "content/a.md": md("001", "publish_at: 2026-12-25T12:00:00Z"),
  });
  let count = 0;
  const { guild } = discord(() => {
    if (++count === 1) throw { status: 429, retry_after: 600 };
    return { id: "sent" };
  });
  await assert.rejects(engine.tick(guild));
  await engine.tick(guild);
  assert.equal(count, 1);
  t.mock.timers.tick(601000);
  await engine.tick(guild);
  assert.equal(db.row("001")?.status, "published");
});

test("sync parses an unchanged tree again when its snapshot predates exact times", async () => {
  const { engine, db } = await setup(config(), {
    "content/a.md": md("001", "publish_at: 2026-12-25T12:00:00Z"),
  });
  const old = db.snapshot();
  delete old.posts[0].timed;
  db.write("snapshot", old);
  await engine.sync();
  assert.equal(db.snapshot().posts[0].timed, true);
});

test("a safe rate-limit retry waits, then recovers without bypassing spacing", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-14T12:00Z"),
  });
  const { engine, db } = await setup(
    config({
      scheduling: { max_posts_per_day: 2 },
      series: { tips: { asset: null, time: "12:20" } },
    }),
    {
      "schedule.json": '{"start_date":"2026-12-14"}',
      "content/a.md": md(),
      "content/b.md": md("002", "day: 0\nseries: tips"),
    },
  );
  let count = 0;
  const { guild } = discord(() => {
    if (++count === 1) throw { status: 429, retry_after: 600 };
    return { id: "sent" };
  });
  await assert.rejects(engine.tick(guild));
  t.mock.timers.tick(599000);
  await engine.tick(guild);
  assert.equal(count, 1);
  t.mock.timers.tick(2000);
  await engine.tick(guild);
  assert.equal(db.row("001")?.attempts, 2);
  t.mock.timers.tick(3600000);
  await engine.tick(guild);
  assert.equal(db.row("002"), undefined);
  t.mock.timers.tick(3 * 3600000);
  await engine.tick(guild);
  assert.equal(db.row("002")?.status, "published");
});

test("invalid configuration and untrusted destinations fail closed", () => {
  assert.throws(() => config({ channels: { general: "not an ID" } }));
  assert.throws(() => config({ repository: { owner: "../other" } }));
  assert.throws(() => config({ scheduling: { timezone: "not a zone" } }));
  assert.throws(() => config({ digest: { enabled: true } }));
  const c = config({
    series: { tips: { channel: "general", enabled: false } },
  });
  const post = parsePost(
    md("tips", "day: 0\nseries: tips").replace(
      "channel: general",
      "channel: default",
    ),
    c,
    "2026-01-01",
  );
  assert.equal(post.channel, "general");
  assert.equal(post.enabled, false);
  assert.throws(
    () => parsePost(md().replace("general", "admin"), c, "2026-01-01"),
    /Unmapped/,
  );
});

test("a timeout after a successful embed send reconciles only Benchy's own marker", async () => {
  const { engine, db } = await setup(config(), {
    "content/a.md": md("a", "day: 1\nformat: embed"),
  });
  const { guild, messages } = discord((opts) => {
    for (const author of ["someone", "bot"])
      messages.set(author, {
        id: author,
        author: { id: author },
        content: "",
        embeds: opts.embeds,
      });
    throw new Error("timeout");
  });
  await engine.tick(guild);
  assert.equal(db.row("a")?.message, "bot");
});

function forumDiscord(
  create: (options: {
    name: string;
    message: MessageCreateOptions;
    appliedTags: string[];
  }) => unknown,
  options: { requireTag?: boolean; tags?: object[] } = {},
) {
  const threads = new Collection<string, unknown>();
  const forum = {
    type: ChannelType.GuildForum,
    id: channel,
    permissionsFor: () => ({ has: () => true }),
    flags: {
      has: (flag: string) => flag === "RequireTag" && options.requireTag,
    },
    availableTags: options.tags ?? [],
    threads: {
      create,
      fetchActive: async () => ({ threads }),
      fetchArchived: async () => ({
        threads: new Collection(),
        hasMore: false,
      }),
    },
  };
  const guild = {
    id: guildId,
    client: { user: { id: "bot" } },
    members: { me: {} },
    channels: { fetch: async () => forum },
  };
  return { guild: guild as unknown as Guild, threads };
}

test("a post to a forum channel becomes a forum post and records its ID", async () => {
  const { engine, db } = await setup(config(), {
    "content/a.md": md("a", "day: 1\ntitle: Weekly showcase\nformat: embed"),
  });
  const created: unknown[] = [];
  const { guild } = forumDiscord((options) => {
    created.push(options);
    return { id: "post-1" };
  });
  await engine.tick(guild);
  assert.equal(db.row("a")?.status, "published");
  assert.equal(db.row("a")?.message, "post-1");
  const [options] = created as {
    name: string;
    message: MessageCreateOptions;
    appliedTags: string[];
  }[];
  assert.equal(created.length, 1);
  assert.equal(options.name, "Weekly showcase");
  assert.deepEqual(options.appliedTags, []);
  assert.equal(options.message.nonce, undefined);
  assert.ok(options.message.embeds?.length);
});

test("forums that require a tag get the first usable tag, or fail validation", async () => {
  const tags = [
    { id: "solved", name: "Solved", moderated: false },
    { id: "staff", name: "Staff", moderated: true },
    { id: "showcase", name: "Showcase", moderated: false },
  ];
  const { engine, db } = await setup(config(), {
    "content/a.md": md("a", "day: 1\ntitle: Tagged"),
  });
  const created: { appliedTags: string[] }[] = [];
  const tagged = forumDiscord(
    (options) => {
      created.push(options);
      return { id: "post-2" };
    },
    { requireTag: true, tags },
  );
  await engine.tick(tagged.guild);
  assert.deepEqual(created[0].appliedTags, ["showcase"]);
  assert.equal(db.row("a")?.message, "post-2");
  const untagged = forumDiscord(() => ({ id: "x" }), {
    requireTag: true,
    tags: tags.slice(0, 2),
  });
  await assert.rejects(destination(untagged.guild, channel), /requires a tag/);
});

test("a timeout after a forum post was created recovers the post by its marker", async () => {
  const { engine, db } = await setup(config(), {
    "content/a.md": md("a", "day: 1\nformat: embed"),
  });
  const { guild, threads } = forumDiscord((options) => {
    threads.set("post-3", {
      id: "post-3",
      ownerId: "bot",
      createdTimestamp: Date.now(),
      fetchStarterMessage: async () => ({
        author: { id: "bot" },
        content: "",
        embeds: options.message.embeds,
      }),
    });
    throw new Error("timeout");
  });
  await engine.tick(guild);
  assert.equal(db.row("a")?.status, "published");
  assert.equal(db.row("a")?.message, "post-3");
});

test("forum post names use the title, or the series with its date, within 100 characters", () => {
  const c = config();
  const name = (fields: string, body?: string) =>
    postName(parsePost(md("a", fields, body), c, "2020-01-01"), c);
  assert.equal(name("day: 1\ntitle: Hello"), "Hello");
  assert.equal(
    name("day: 1\nseries: showcase"),
    "Showcase Saturday · 2020-01-02",
  );
  assert.equal(name("day: 1", "**Big** _news_\n\nMore text"), "Big news");
  assert.equal(name("day: 1\ntitle: " + "x".repeat(150)).length, 100);
});

test("a failed download leaves the previous complete snapshot intact", async () => {
  const { db, engine } = await setup();
  const previous = db.snapshot();
  const api = new GitHub(undefined, async (url) =>
    String(url).includes("trees/")
      ? Response.json({
          sha: "changed",
          tree: [
            {
              path: "content/new.md",
              sha: "a".repeat(40),
              mode: "100644",
              size: 100,
              type: "blob",
            },
          ],
        })
      : new Response(null, { status: 503 }),
  );
  await assert.rejects(new Engine(engine.c, db, api).sync(), /503/);
  assert.deepEqual(db.snapshot(), previous);
});

function feed(...names: string[]) {
  return (
    "<rss><channel>" +
    names
      .map(
        (name) =>
          `<item><title>Shipped: ${name}</title><guid>${name}</guid><link>https://printbench.app/roadmap/#${name}</link><description>&lt;p&gt;Notes &amp;amp; tips @everyone&lt;/p&gt;</description></item>`,
      )
      .join("") +
    "</channel></rss>"
  );
}
function roadmapConfig(extra: object = {}) {
  return config({
    channels: { roadmap: channel },
    repository: { enabled: false },
    roadmap: { enabled: true },
    ...extra,
  });
}
test("roadmap stages the oldest entries first and transitions to immediate updates after restart", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-01T12:00Z"),
  });
  const dir = mkdtempSync(join(tmpdir(), "roadmap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = roadmapConfig();
  const { db, store } = await setup(c, {}, dir);
  let names = ["four", "three", "two", "one", "one"];
  const requests: { url: string; headers: Headers }[] = [];
  const get: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers) });
    if (requests.length === 3) return new Response(null, { status: 304 });
    return new Response(feed(...names), { headers: { etag: '"v1"' } });
  };
  const sends: MessageCreateOptions[] = [];
  const { guild } = discord((opts) => {
    sends.push(opts);
    return { id: "sent" + sends.length };
  });
  const engine = new Engine(c, db, new GitHub(), get);
  await Promise.all([
    engine.tick(guild),
    new Engine(c, db, new GitHub(), get).tick(guild),
  ]);
  assert.equal(sends.length, 1);
  const first = sends[0].embeds?.[0] as APIEmbed;
  assert.equal(first.url, "https://printbench.app/roadmap/");
  assert.match(first.description!, /#one[\s\S]*#two[\s\S]*#three/);
  assert.doesNotMatch(first.description!, /#four|<p>/);
  assert.match(first.description!, /Notes & tips/);
  assert.deepEqual(sends[0].allowedMentions?.parse, []);
  assert.equal(db.roadmap().seen.length, 4);
  store.close();
  const other = new Store(dir);
  const resumed = new Engine(c, other.community(guildId), new GitHub(), get);
  t.mock.timers.tick(23 * 3600000);
  await resumed.tick(guild);
  assert.equal(sends.length, 1);
  t.mock.timers.tick(3600000);
  await resumed.tick(guild);
  assert.equal(sends.length, 2);
  assert.match((sends[1].embeds?.[0] as APIEmbed).description!, /#four/);
  names = ["five", "three", "four"];
  t.mock.timers.tick(15 * 60000);
  await resumed.tick(guild);
  assert.equal(sends.length, 3);
  assert.match((sends[2].embeds?.[0] as APIEmbed).description!, /#five/);
  t.mock.timers.tick(15 * 60000);
  await resumed.tick(guild);
  assert.equal(sends.length, 3);
  assert.ok(requests.length >= 5);
  for (const { url, headers } of requests) {
    assert.equal(url, "https://printbench.app/roadmap/rss.xml");
    assert.equal(headers.has("authorization"), false);
  }
  assert.equal(requests.at(-1)!.headers.get("if-none-match"), '"v1"');
  assert.equal(resumed.db.read("roadmapError", ""), "");
  other.close();
});

test("paused roadmap previews, skips and survives an invalid refresh without skipping an uncertain send", async () => {
  const c = roadmapConfig({
    start_paused: true,
    roadmap: { enabled: true, batch_size: 1 },
  });
  const { db } = await setup(c);
  let xml = feed("three", "two", "one");
  const engine = new Engine(c, db, new GitHub(), async () => new Response(xml));
  let sends = 0;
  const { guild } = discord(() => {
    sends++;
    throw Error("timeout");
  });
  await engine.tick(guild);
  const post = db.roadmap().current!;
  assert.match(post.body, /#one/);
  assert.equal(sends, 0);
  db.change(post.id, "skip");
  xml = "<broken>";
  await engine.refreshRoadmap(true);
  assert.match(db.read("roadmapError", ""), /malformed/);
  db.write("paused", false);
  await engine.tick(guild);
  await engine.tick(guild);
  assert.equal(sends, 1);
  const current = db.roadmap().current!;
  assert.match(current.body, /#two/);
  assert.equal(db.row(current.id)?.status, "uncertain");
  assert.equal(db.roadmap().queue.length, 1);
});

test("roadmap and community limits are independent, with both using the same delivery history", async () => {
  const c = config({
    channels: { general: channel, roadmap: channel },
    roadmap: { enabled: true },
  });
  const { db } = await setup(c);
  const engine = new Engine(
    c,
    db,
    new GitHub(),
    async () => new Response(feed("one")),
  );
  await engine.tick(discord().guild);
  assert.equal(db.history().filter((r) => r.status === "published").length, 2);
  assert.ok(db.row("001"));
  assert.throws(
    () => config({ roadmap: { enabled: true } }),
    /roadmap channel/,
  );
});

test("a digest 401 explains the token setting without blocking immediate sync", async () => {
  const c = config({
    digest: { enabled: true, repositories: ["PrintBench/app"] },
  });
  const { db } = await setup(c);
  let calls = 0;
  const api = new GitHub("  private-test-value  ", async (_url, init) => {
    calls++;
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer private-test-value",
    );
    if (calls === 1) return new Response("private-test-value", { status: 401 });
    return Response.json({ sha: "clean", tree: [] });
  });
  const engine = new Engine(c, db, api);
  await assert.rejects(engine.digest(Date.now(), false), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /401.*COMMUNITY_GITHUB_TOKEN/);
    assert.doesNotMatch(error.message, /private-test-value/);
    return true;
  });
  assert.equal(api.retryAt, 0);
  assert.equal(api.authenticationFailed, true);
  await engine.sync();
  assert.equal(calls, 2);
  assert.equal(api.authenticationFailed, false);
});

test("automatic digest authentication failures wait for recovery without consuming attempts", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-13T19:00Z"),
  });
  const c = config({
    digest: { enabled: true, repositories: ["PrintBench/app"] },
  });
  const { db } = await setup(c, {});
  let calls = 0;
  const api = new GitHub(undefined, async () => {
    calls++;
    return new Response(null, { status: 401 });
  });
  const engine = new Engine(c, db, api);
  await engine.tick(discord().guild);
  assert.match(db.read("digestError", ""), /401.*Set COMMUNITY_GITHUB_TOKEN/);
  assert.equal(db.read("digestFailure", null), null);
  t.mock.timers.tick(3600000);
  await engine.tick(discord().guild);
  assert.equal(calls, 1);
  await assert.rejects(engine.sync(), /401.*COMMUNITY_GITHUB_TOKEN/);
  assert.equal(calls, 2);
  assert.equal(api.retryAt, 0);
});

function weeklyConfig(extra: object = {}) {
  return config({
    series: {},
    digest: { repositories: ["PrintBench/app"], skip_empty: false },
    ...extra,
  });
}
test("digest preview restores a missing weekly image even with an unchanged Git tree", async () => {
  const c = weeklyConfig();
  const { db, engine, repo } = await setup(c, { "assets/weekly.png": png });
  const previous = db.snapshot();
  db.refresh(previous, previous.synced, []);
  assert.equal(db.hasFile("assets/weekly.png"), false);
  const now = Date.now();
  const id = period(c, now).id;
  db.write(id, {
    id,
    series: "weekly",
    body: "Weekly report",
    channel: "general",
    events: [],
  });
  const count = repo.requests.length;
  const preview = await engine.digest(now, false);
  assert.ok(preview);
  const body = payload(preview, c, db);
  assert.equal(
    (body.embeds?.[0] as APIEmbed).image?.url,
    "attachment://weekly.png",
  );
  assert.deepEqual(body.files, [{ name: "weekly.png", attachment: png }]);
  assert.ok(repo.requests.length > count);
  const after = repo.requests.length;
  await engine.digest(now, false);
  assert.equal(repo.requests.length, after);
});
test("fresh digest preview waits for a cold cache and explains repository and image failures", async () => {
  const c = weeklyConfig();
  const db = new Store(":memory:").community(guildId);
  const api = new GitHub(undefined, async (url) => {
    if (String(url).includes("/git/trees/"))
      return Response.json({ sha: "tree", tree: [] });
    return Response.json([]);
  });
  const engine = new Engine(c, db, api);
  await assert.rejects(
    engine.digest(Date.now(), false),
    /assets\/weekly.png: not found in PrintBench\/printbench-community on main/,
  );
  const denied = new GitHub(undefined, async (url) =>
    String(url).includes("/git/trees/")
      ? new Response(null, { status: 404 })
      : Response.json([]),
  );
  await assert.rejects(
    new Engine(c, db, denied).digest(Date.now(), false),
    /404.*printbench-community.*Contents read/,
  );
  const invalid = source({ "assets/weekly.png": "broken" });
  const now = Date.now();
  db.write(period(c, now).id, { body: "Weekly", events: [] });
  await assert.rejects(
    new Engine(c, db, invalid.api).digest(now, false),
    /weekly.png: invalid image data/,
  );
});
test("digest preview without repository sync omits the image and requests only activity", async () => {
  const c = weeklyConfig({ repository: { enabled: false } });
  const db = new Store(":memory:").community(guildId);
  const engine = new Engine(
    c,
    db,
    new GitHub(undefined, async (url) => {
      assert.ok(!String(url).includes("/git/"));
      return Response.json([]);
    }),
  );
  const preview = await engine.digest(Date.now(), false);
  assert.ok(preview);
  const body = payload(preview, c, db);
  assert.equal(body.files, undefined);
  assert.equal((body.embeds?.[0] as APIEmbed).image, undefined);
});

test("all built-in series use their own inline banner and branded embed", async () => {
  const banners = {
    development: "development-monday.png",
    tips: "tuesday-tips.png",
    spotlight: "printbench-spotlight.png",
    labs: "labs.png",
    filament: "filament-friday.png",
    showcase: "showcase-saturday.png",
    weekly: "weekly.png",
    installation: "installation-tips.png",
  };
  const files: Record<string, string | Buffer> = {};
  for (const [id, name] of Object.entries(banners)) {
    files["content/" + id + ".md"] = md(
      id,
      "day: 0\nseries: " + id + "\ntitle: Topic",
      "Markdown **body**",
    );
    files["assets/" + name] = png;
  }
  const c = config({ series: {} });
  const { db, engine } = await setup(c, files);
  assert.deepEqual(db.snapshot().errors, []);
  assert.equal(db.items().length, 8);
  for (const { post } of db.items()) {
    const banner = banners[post.id as keyof typeof banners];
    const preview = payload(post, c, db);
    const embed = preview.embeds?.[0] as APIEmbed;
    assert.ok(embed.author?.icon_url);
    assert.ok(embed.author.name.includes(c.series[post.id].name));
    assert.equal(embed.color, c.series[post.id].color);
    assert.equal(embed.title, "Topic");
    assert.equal(embed.description, "Markdown **body**");
    assert.equal(embed.image?.url, "attachment://" + banner);
    assert.deepEqual(preview.files, [{ attachment: png, name: banner }]);
    let sent: MessageCreateOptions | undefined;
    await engine.send(
      discord((body) => {
        sent = body;
        return { id: post.id };
      }).guild,
      post,
      "publish",
    );
    assert.deepEqual(sent, preview);
  }
});

test("starter headings become series labels or titles and Spotlight follows the renamed banner", async () => {
  const c = config({
    channels: {
      "feature-spotlight": channel,
      "print-talk": channel,
      "install-help": channel,
    },
  });
  const { db, engine, repo } = await setup(c, {
    "content/002.md": md("002", "day: 1", "**Tuesday Tips**\n\nA tip.").replace(
      "general",
      "print-talk",
    ),
    "content/003.md": md(
      "003",
      "day: 2\nasset: spotlight.png",
      "**Your library, your storage**\n\nA feature.",
    ).replace("general", "feature-spotlight"),
    "content/013.md": md(
      "013",
      "day: 24",
      "**Backup reminder**\n\nA reminder.",
    ).replace("general", "install-help"),
    "assets/tuesday-tips.png": png,
    "assets/printbench-spotlight.png": png,
    "assets/installation-tips.png": png,
  });
  assert.deepEqual(db.snapshot().errors, []);
  assert.deepEqual(
    db.items().map(({ post: p }) => [p.series, p.title, p.body, p.asset]),
    [
      ["tips", undefined, "A tip.", "tuesday-tips.png"],
      [
        "spotlight",
        "Your library, your storage",
        "A feature.",
        "printbench-spotlight.png",
      ],
      [
        "installation",
        "Backup reminder",
        "A reminder.",
        "installation-tips.png",
      ],
    ],
  );
  repo.data["assets/spotlight.png"] = png;
  await engine.sync();
  assert.equal(db.items()[1].post.asset, "spotlight.png");
});

test("series retain image overrides and unrelated body headings", () => {
  const c = config();
  const plain = parsePost(
    md("a", "day: 0\nseries: tips\nasset: null", "**Tuesday Tips**\n\nBody"),
    c,
    "2026-12-14",
  );
  assert.equal(plain.asset, undefined);
  assert.equal(plain.body, "Body");
  const custom = parsePost(
    md(
      "b",
      "day: 0\nseries: tips\ntitle: Topic\nasset: custom.png",
      "**Another heading**\n\nBody",
    ),
    c,
    "2026-12-14",
  );
  assert.equal(custom.asset, "custom.png");
  assert.equal(custom.body, "**Another heading**\n\nBody");
});

test("every community post is an embed and plain message format is rejected", () => {
  const c = config();
  for (const [meta, body] of [
    ["day: 0", "Plain text with no series"],
    ["day: 0\nformat: embed", "🎄 **Emoji before the heading**\n\nBody"],
    ["day: 0\nseries: tips", "**Tuesday Tips**\n\nBody"],
  ]) {
    const message = format(
      parsePost(md("a", meta, body), c, "2026-12-14"),
      c,
      guildId,
    );
    assert.equal(message.content, undefined);
    assert.equal(message.embeds?.length, 1);
    assert.ok((message.embeds![0] as APIEmbed).description);
  }
  assert.throws(
    () => parsePost(md("a", "day: 0\nformat: message"), c, "2026-12-14"),
    /Remove format: message/,
  );
});

test("series delivery recovery uses the header link and still recognises legacy footer markers", async () => {
  for (const legacy of [false, true]) {
    const c = config({ series: { tips: { footer: "PrintBench Community" } } });
    const { db, engine } = await setup(c, {
      "content/a.md": md("a", "day: 0\nseries: tips"),
      "assets/tuesday-tips.png": png,
    });
    const { guild, messages } = discord((opts) => {
      const embed = opts.embeds?.[0] as APIEmbed;
      assert.equal(embed.footer?.text, "PrintBench Community");
      assert.equal(
        embed.author?.url,
        "https://printbench.app/#benchy-" + opts.nonce,
      );
      const delivered = legacy
        ? { footer: { text: "PrintBench Community · Benchy • " + opts.nonce } }
        : embed;
      messages.set("original", {
        id: "original",
        author: { id: "bot" },
        content: "",
        embeds: [delivered],
      });
      throw new Error("timeout");
    });
    await engine.tick(guild);
    assert.equal(db.row("a")?.message, "original");
  }
});

test("welcome sync maintains one message with linked embeds and one schedule image", async (t) => {
  const c = settings('{"enabled":true}', { general: role }, undefined, {
    "welcome-and-rules": channel,
  });
  const copy = {
    greeting: { title: "Welcome", description: "Start in #welcome-and-rules" },
    embeds: [
      { title: "Welcome", description: "Visit #general." },
      { title: "Schedule", description: "Seven days" },
    ],
    asset: "weekly-schedule.png",
  };
  const path = "assets/" + copy.asset;
  const { store, engine, db, repo } = await setup(c, {
    "welcome.json": JSON.stringify(copy),
    [path]: png,
  });
  t.after(() => store.close());
  let sends = 0,
    edits = 0;
  const message = {
    id: "one",
    author: { id: "bot" },
    embeds: [] as APIEmbed[],
    edit: async (body: MessageCreateOptions & { attachments: unknown[] }) => {
      edits++;
      assert.deepEqual(body.attachments, []);
      message.embeds = body.embeds as APIEmbed[];
      return message;
    },
  };
  let deleted = false;
  const { guild, messages } = discord((body) => {
    sends++;
    assert.deepEqual(body.allowedMentions?.parse, []);
    assert.equal(body.files?.length, 1);
    message.embeds = body.embeds as APIEmbed[];
    messages.set(message.id, message);
    return message;
  });
  const dest = await guild.channels.fetch(channel);
  assert.ok(dest?.type === ChannelType.GuildText);
  Object.assign(dest.messages, {
    fetch: async (query: { message?: string }) => {
      if (!query.message) return messages;
      if (deleted) throw Object.assign(Error(), { code: 10008 });
      return message;
    },
  });
  Object.assign(guild.channels, { fetch: async () => dest });
  assert.equal(db.items().length, 0);
  assert.equal(engine.greeting()?.description, `Start in <#${channel}>`);
  db.write("paused", true);
  await engine.syncAndMaintain(guild);
  assert.equal(sends, 0);
  db.write("paused", false);
  await engine.syncAndMaintain(guild);
  assert.equal(message.embeds[0].description, `Visit <#${role}>.`);
  assert.equal(
    message.embeds[1].image?.url,
    "attachment://weekly-schedule.png",
  );
  await engine.syncAndMaintain(guild);
  assert.equal(edits, 0);
  copy.embeds[0].description = "New copy";
  repo.data["welcome.json"] = JSON.stringify(copy);
  await engine.syncAndMaintain(guild);
  assert.equal(message.embeds[0].description, "New copy");
  assert.equal(edits, 1);
  repo.data[path] = Buffer.concat([
    png.subarray(0, 40),
    Buffer.from([0]),
    png.subarray(40),
  ]);
  await engine.syncAndMaintain(guild);
  assert.equal(edits, 2);
  assert.equal(sends, 1);
  deleted = true;
  messages.clear();
  await engine.syncAndMaintain(guild);
  assert.equal(sends, 2);
  delete repo.data[path];
  assert.match(
    (await engine.syncAndMaintain(guild)).errors.join(" "),
    /not found/,
  );
  copy.embeds[0].description = "Try #missing";
  repo.data["welcome.json"] = JSON.stringify(copy);
  assert.match(
    (await engine.syncAndMaintain(guild)).errors.join(" "),
    /Unmapped channel missing/,
  );
  assert.equal(sends, 2);
  assert.equal(edits, 2);
});

test("/announce previews a repository announcement and publishes it once through the community history", async () => {
  const c = config({ channels: { general: channel, announcements: channel } });
  const announcement = [
    "---",
    'id: "059"',
    "channel: announcements",
    'publish_at: "2099-01-01T12:00:00+00:00"',
    "---",
    "**PrintBench v0.13.0 is here**",
    "",
    "Release notes @everyone",
  ].join("\n");
  const { store, db, engine } = await setup(c, {
    "content/general/001.md": md(),
    "content/announcements/059.md": announcement,
  });
  assert.deepEqual(db.snapshot().errors, []);
  const sent: MessageCreateOptions[] = [];
  const { guild } = discord((body) => {
    sent.push(body);
    return { id: "444444444444444444" };
  });
  const flow = repositoryAnnouncements(engine);
  const replies: Record<string, unknown>[] = [];
  const manager = { has: () => true };
  function slash(post: string | null, id = "500000000000000001") {
    return {
      id,
      guildId,
      user: { id: "moderator" },
      member: { permissions: manager },
      memberPermissions: manager,
      options: {
        getChannel: () => null,
        getString: () => post,
        getFocused: () => "v0.13",
      },
      deferReply: async () => {},
      editReply: async (body: Record<string, unknown>) => replies.push(body),
      respond: async (body: unknown) => replies.push({ choices: body }),
    } as never;
  }
  function button(action: string, key: string, user = "moderator") {
    return {
      customId: "announce-post:" + action + ":" + key,
      guild,
      guildId,
      user: { id: user },
      member: { permissions: manager },
      deferUpdate: async () => {},
      update: async (body: Record<string, unknown>) => replies.push(body),
      editReply: async (body: Record<string, unknown>) => replies.push(body),
    } as never;
  }

  await flow.autocomplete(slash(null));
  assert.deepEqual(replies.pop(), {
    choices: [{ name: "059 · PrintBench v0.13.0 is here", value: "059" }],
  });

  await flow.preview(slash("059"));
  const preview = replies.pop() as { content: string; embeds: APIEmbed[] };
  assert.match(preview.content, /Preview of 059 for <#222222222222222222>/);
  const [embed] = preview.embeds;
  assert.equal(embed.title, "PrintBench v0.13.0 is here");
  assert.equal(embed.description, "Release notes @everyone");
  assert.equal(embed.author?.name, "PrintBench · Announcement");
  assert.equal(embed.image, undefined);
  await assert.rejects(
    flow.button(button("publish", "500000000000000001", "someone")),
    /unavailable/,
  );

  await flow.preview(slash("059", "500000000000000002"));
  await flow.button(button("publish", "500000000000000002"));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].allowedMentions?.parse, []);
  assert.match(String(replies.at(-1)?.content), /Published 059/);
  assert.equal(db.row("059")?.status, "published");
  await assert.rejects(
    flow.preview(slash("059", "500000000000000003")),
    /already been published/,
  );
  await assert.rejects(
    repositoryAnnouncements().preview(slash("059")),
    /COMMUNITY_ENABLED/,
  );
  store.close();
});
