import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { watchList } from "../src/config.js";
import {
  acceptDelivery,
  parseRelease,
  releasePoller,
  webServer,
} from "../src/github.js";
import { Store } from "../src/store.js";

const repository = "PrintBench/printbench";
const webhookSecret = "a-staging-test-secret-of-sufficient-length";
const delivery = "7b68c995-85b5-43ce-af7e-7b669a6e3ab4";

test("the OAuth callback uses a private response and forwards the authorization state", async (t) => {
  const store = new Store(":memory:");
  const server = webServer(
    { watch: watchList(repository), webhookSecret },
    store,
    () => true,
    () => true,
    async (url) => {
      assert.equal(url.searchParams.get("state"), "test-state");
      assert.equal(url.searchParams.get("code"), "test-code");
      return { status: 200, body: "Contributor role granted.\n" };
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(
    `http://127.0.0.1:${address.port}/oauth/discord/callback?state=test-state&code=test-code`,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(await response.text(), "Contributor role granted.\n");
});

test("webhooks verify the exact body, restrict the repository, and persist a single opened event", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "benchy-webhook-"));
  const store = new Store(directory);
  const server = webServer(
    { watch: watchList(repository), webhookSecret },
    store,
    () => false,
    () => true,
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const issue = {
    number: 11,
    title: "A first issue",
    user: { login: "staging-user" },
  };
  async function send(
    body: object,
    { valid = true, event = "issues", declaredDelivery = delivery } = {},
  ) {
    const data = JSON.stringify(body);
    const raw = valid ? data : `${data} `;
    return fetch(`${origin}/webhooks/github`, {
      method: "POST",
      body: raw,
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": declaredDelivery,
        "X-Hub-Signature-256": `sha256=${createHmac("sha256", webhookSecret).update(data).digest("hex")}`,
      },
    });
  }

  const payload = {
    repository: { full_name: repository },
    action: "opened",
    issue,
  };
  assert.equal((await fetch(`${origin}/health`)).status, 200);
  assert.equal((await fetch(`${origin}/ready`)).status, 503);
  assert.equal((await send(payload, { valid: false })).status, 401);
  assert.equal(
    (await send({ ...payload, repository: { full_name: "other/private" } }))
      .status,
    204,
  );
  assert.equal((await send({ ...payload, action: "edited" })).status, 204);
  assert.equal(
    (await send({ ...payload, issue: { ...issue, number: -1 } })).status,
    400,
  );
  assert.equal((await send(payload)).status, 202);
  assert.equal((await send(payload)).status, 202);
  assert.equal(
    (
      await send(
        { ...payload, pull_request: { ...issue, number: 12 } },
        {
          event: "pull_request",
          declaredDelivery: "7b68c995-85b5-43ce-af7e-7b669a6e3ab5",
        },
      )
    ).status,
    202,
  );

  const reopened = new Store(directory);
  try {
    assert.deepEqual(
      reopened
        .nextJobs()
        .map(({ job }) => job.kind === "activity" && [job.event, job.number]),
      [
        ["issue", 11],
        ["pull", 12],
      ],
    );
  } finally {
    reopened.close();
  }
});

test("release polling baselines the full snapshot and announces a prerelease promotion across restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "benchy-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const oldRelease = {
    id: 1,
    tag_name: "v1.0.0",
    published_at: "2026-01-01T00:00:00Z",
    prerelease: false,
    body: "Old notes",
  };
  const candidate = {
    ...oldRelease,
    id: 2,
    tag_name: "v1.1.0-rc.1",
    published_at: "2026-01-02T00:00:00Z",
    prerelease: true,
    body: "## What's new\nBetter @everyone support",
  };
  let items = [oldRelease];
  let etag = '"initial"';
  let conditional = 0;
  const mockFetch: typeof fetch = async (_url, init) => {
    if (new Headers(init?.headers).get("If-None-Match") === etag) {
      conditional++;
      return new Response(null, { status: 304 });
    }
    return Response.json(items, { headers: { ETag: etag } });
  };

  const original = new Store(directory);
  try {
    const poll = releasePoller(repository, original, mockFetch);
    assert.deepEqual(await poll(), { initialized: false, queued: 0 });
    assert.equal(original.nextJobs().length, 0);
    assert.deepEqual(await poll(), { initialized: true, queued: 0 });
    assert.equal(conditional, 1);
    items = [candidate, oldRelease];
    etag = '"candidate"';
    assert.deepEqual(await poll(), { initialized: true, queued: 1 });
    const [queued] = original.nextJobs();
    assert.equal(queued.job.kind, "release");
    assert.equal(queued.job.release.summary, "Better @everyone support");
    assert.equal(queued.job.release.prerelease, true);
    original.sent(queued.id, "staging-discord-message");
  } finally {
    original.close();
  }

  const restored = new Store(directory);
  try {
    items = [{ ...candidate, prerelease: false }, oldRelease];
    etag = '"stable"';
    const poll = releasePoller(repository, restored, mockFetch);
    assert.deepEqual(await poll(), { initialized: true, queued: 1 });
    const [queued] = restored.nextJobs();
    assert.equal(queued.job.kind, "release");
    assert.equal(queued.job.release.prerelease, false);
    assert.deepEqual(await poll(), { initialized: true, queued: 0 });
  } finally {
    restored.close();
  }
});

test("a failed page cannot establish a partial release baseline", async () => {
  const store = new Store(":memory:");
  const first = {
    id: 2,
    tag_name: "v2",
    published_at: "2026-02-01T00:00:00Z",
    prerelease: false,
  };
  const second = {
    ...first,
    id: 1,
    tag_name: "v1",
    published_at: "2026-01-01T00:00:00Z",
  };
  let failed = true;
  const get: typeof fetch = async (input) => {
    if (String(input).includes("&page=2")) {
      return failed
        ? new Response(null, { status: 503 })
        : Response.json([second]);
    }
    return Response.json([first], {
      headers: {
        Link: '<https://api.github.com/repositories/10/releases?per_page=100&page=2>; rel="next"',
      },
    });
  };
  try {
    const poll = releasePoller(repository, store, get);
    await assert.rejects(poll, { status: 503 });
    failed = false;
    assert.deepEqual(await poll(), { initialized: false, queued: 0 });
    assert.equal(store.nextJobs().length, 0);
  } finally {
    store.close();
  }
});

test("the watch list always includes the primary repository and supports owners and exclusions", () => {
  assert.deepEqual(
    watchList(
      "PrintBench/printbench",
      " PrintBench/printbench-pocket, Other/*,!other/secret, ,printbench/PRINTBENCH",
    ),
    {
      repositories: ["PrintBench/printbench", "PrintBench/printbench-pocket"],
      owners: ["Other"],
      excluded: ["other/secret"],
    },
  );
  assert.deepEqual(
    watchList("PrintBench/printbench", "!PrintBench/printbench"),
    {
      repositories: [],
      owners: [],
      excluded: ["PrintBench/printbench"],
    },
  );
  for (const invalid of ["printbench", "!PrintBench/*", "a/b/c", "*/x"])
    assert.throws(() => watchList("PrintBench/printbench", invalid));
});

test("webhooks accept watched repositories, skip private wildcard matches, and queue releases once", () => {
  const store = new Store(":memory:");
  try {
    const watch = watchList(repository, "PrintBench/*,!PrintBench/benchy");
    const opened = (full_name: string, isPrivate: boolean, number: number) =>
      acceptDelivery(store, watch, "issues", delivery, {
        repository: { full_name, private: isPrivate },
        action: "opened",
        issue: { number, title: "Title", user: { login: "someone" } },
      });
    assert.equal(opened("PrintBench/printbench-pocket", false, 1), 202);
    assert.equal(opened("PrintBench/printbench-community", true, 2), 204);
    assert.equal(opened("PrintBench/benchy", false, 3), 204);
    assert.equal(opened("Someone/else", false, 4), 204);
    // Organization webhook pings have no repository.
    assert.equal(
      acceptDelivery(store, watch, "ping", delivery, { zen: "Hi" }),
      204,
    );

    const release = {
      id: 7,
      tag_name: "android-v1.0.0",
      name: "PrintBench Pocket for Android",
      published_at: "2026-12-20T17:24:52Z",
      prerelease: false,
      draft: false,
      body: "Notes",
      assets: [
        {
          name: "PrintBench-Pocket.apk",
          browser_download_url:
            "https://github.com/PrintBench/printbench-pocket/releases/download/android-v1.0.0/PrintBench-Pocket.apk",
        },
        {
          name: "SHA256SUMS",
          browser_download_url:
            "https://github.com/PrintBench/printbench-pocket/releases/download/android-v1.0.0/SHA256SUMS",
        },
      ],
    };
    const published = (action: string, data = release) =>
      acceptDelivery(store, watch, "release", undefined, {
        repository: {
          full_name: "PrintBench/printbench-pocket",
          private: false,
        },
        action,
        release: data,
      });
    assert.equal(published("created"), 204);
    assert.equal(published("published", { ...release, draft: true }), 204);
    assert.equal(published("published"), 202);
    assert.equal(published("released"), 202);
    // The poller's first snapshot of the repository does not repeat it.
    assert.deepEqual(
      store.observeReleases("PrintBench/printbench-pocket", [
        parseRelease(release)!,
      ]),
      { initialized: false, queued: 0 },
    );
    const jobs = store.nextJobs().map(({ job }) => job);
    assert.equal(jobs.length, 2);
    const queued = jobs.find((job) => job.kind === "release");
    assert.ok(queued?.kind === "release");
    assert.equal(queued.repository, "PrintBench/printbench-pocket");
    assert.equal(queued.release.name, "PrintBench Pocket for Android");
    assert.deepEqual(queued.release.download, {
      label: "Download PrintBench-Pocket.apk",
      url: release.assets[0].browser_download_url,
    });
  } finally {
    store.close();
  }
});

test("release downloads prefer the Compose file and skip ambiguous assets", () => {
  const base = {
    id: 1,
    tag_name: "v1.0.0",
    name: "v1.0.0",
    published_at: "2026-01-01T00:00:00Z",
    prerelease: false,
  };
  const asset = (name: string) => ({
    name,
    browser_download_url: `https://github.com/PrintBench/printbench/releases/download/v1.0.0/${name}`,
  });
  const parsed = parseRelease({
    ...base,
    assets: [asset("clipper.zip"), asset("compose.yaml"), asset("clipper.xpi")],
  })!;
  assert.equal(parsed.name, undefined);
  assert.equal(parsed.download?.label, "Download Compose file");
  assert.equal(
    parseRelease({ ...base, assets: [asset("a.zip"), asset("b.zip")] })!
      .download,
    null,
  );
  assert.equal(parseRelease({ ...base, assets: [] })!.download, null);
});
