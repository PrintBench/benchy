import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Config, Watch } from "./config.js";
import { contributorCallback, includes } from "./config.js";
import { errorDetails, log } from "./log.js";
import type { Release, Store } from "./store.js";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

export function validSignature(
  body: Buffer,
  signature: string | undefined,
  secret: string,
) {
  if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

/** Returns the canonical name of a repository Benchy watches, or null. */
export function watchedRepository(watch: Watch, data: unknown) {
  const repository = object(data);
  const name = repository.full_name;
  if (typeof name !== "string" || !/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(name))
    return null;
  if (includes(watch.excluded, name)) return null;
  if (includes(watch.repositories, name)) return name;
  // An organization webhook also reports private repositories. Only announce public ones.
  if (
    includes(watch.owners, name.split("/")[0]) &&
    repository.private === false
  )
    return name;
  return null;
}

const releaseActions = new Set(["published", "released", "prereleased"]);

export function acceptDelivery(
  store: Store,
  watch: Watch,
  event: string | undefined,
  delivery: string | undefined,
  data: unknown,
) {
  // Pings and other events need no work. Organization pings carry no repository.
  if (event !== "issues" && event !== "pull_request" && event !== "release")
    return 204;
  const payload = object(data);
  const repository = watchedRepository(watch, payload.repository);
  if (!repository) return 204;

  if (event === "release") {
    if (
      typeof payload.action !== "string" ||
      !releaseActions.has(payload.action)
    )
      return 204;
    let release: Release | null;
    try {
      release = parseRelease(payload.release);
    } catch {
      return 400;
    }
    if (!release) return 204;
    store.releasePublished(repository, release);
    return 202;
  }

  if (payload.action !== "opened") return 204;
  if (
    !delivery ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(delivery)
  )
    return 400;

  const item = object(payload[event === "issues" ? "issue" : "pull_request"]);
  const author = object(item.user).login;
  const { title, number } = item;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof title !== "string" ||
    !title.trim() ||
    typeof author !== "string" ||
    !author.trim()
  )
    return 400;

  const kind = event === "issues" ? "issue" : "pull";
  store.enqueue(`github:${repository.toLowerCase()}:${kind}:${number}`, {
    kind: "activity",
    repository,
    event: kind,
    delivery,
    number,
    title: title.slice(0, 260),
    author: author.slice(0, 80),
  });
  return 202;
}

async function rawBody(request: IncomingMessage) {
  const maxBytes = 1024 * 1024;
  if (Number(request.headers["content-length"]) > maxBytes) return null;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export function webServer(
  config: Pick<Config, "watch" | "webhookSecret">,
  store: Store,
  ready: () => boolean,
  enabled: () => boolean,
  claim?: (url: URL) => Promise<{ status: number; body: string }>,
) {
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 5000 },
    async (request, response) => {
      function end(status: number, message?: string) {
        response
          .writeHead(status, { "Content-Type": "text/plain; charset=utf-8" })
          .end(message);
      }

      try {
        if (
          claim &&
          request.method === "GET" &&
          request.url?.split("?")[0] === contributorCallback
        ) {
          response.setHeader("Cache-Control", "no-store");
          response.setHeader("Referrer-Policy", "no-referrer");
          if (!enabled()) return end(503);
          const result = await claim(new URL(request.url, "http://localhost"));
          return end(result.status, result.body);
        }
        if (request.method === "GET" && request.url === "/health")
          return end(200, "ok\n");
        if (request.method === "GET" && request.url === "/ready") {
          return ready()
            ? end(200, "ready\n")
            : end(503, "starting or reconnecting\n");
        }
        if (request.method !== "POST" || request.url !== "/webhooks/github")
          return end(404);
        if (!enabled()) return end(503);
        if (
          request.headers["content-type"]?.split(";")[0].trim() !==
          "application/json"
        )
          return end(415);

        const body = await rawBody(request);
        if (!body) {
          response.setHeader("Connection", "close");
          request.resume();
          return end(413);
        }
        const signature = request.headers["x-hub-signature-256"];
        if (
          !validSignature(
            body,
            typeof signature === "string" ? signature : undefined,
            config.webhookSecret,
          )
        ) {
          return end(401);
        }
        let payload: unknown;
        try {
          payload = JSON.parse(body.toString("utf8"));
        } catch {
          return end(400);
        }
        const event = request.headers["x-github-event"];
        const delivery = request.headers["x-github-delivery"];
        return end(
          acceptDelivery(
            store,
            config.watch,
            typeof event === "string" ? event : undefined,
            typeof delivery === "string" ? delivery : undefined,
            payload,
          ),
        );
      } catch (error) {
        log("error", "http_error", errorDetails(error));
        response.destroyed || end(500);
      }
    },
  );
  return server;
}

// Checksums and signatures accompany a download rather than replace it.
const supportingAsset =
  /(?:^|[-_.])(?:sha\d*sums?|checksums?)(?:\.txt)?$|\.(?:asc|sig|pem|sha\d+)$/i;

function releaseDownload(assets: unknown): Release["download"] {
  const files = (Array.isArray(assets) ? assets : [])
    .map(object)
    .filter(
      (asset): asset is { name: string; browser_download_url: string } =>
        typeof asset.name === "string" &&
        typeof asset.browser_download_url === "string" &&
        asset.browser_download_url.startsWith("https://github.com/"),
    );
  const compose = files.find(({ name }) => name === "compose.yaml");
  if (compose)
    return {
      label: "Download Compose file",
      url: compose.browser_download_url,
    };
  const downloads = files.filter(({ name }) => !supportingAsset.test(name));
  if (downloads.length !== 1) return null;
  const [file] = downloads;
  return {
    label: `Download ${file.name}`.slice(0, 80),
    url: file.browser_download_url,
  };
}

export function parseRelease(data: unknown): Release | null {
  const {
    id,
    tag_name: tag,
    name,
    assets,
    body,
    published_at: published,
    draft,
    prerelease,
  } = object(data);
  if (draft === true) return null;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof tag !== "string" ||
    !tag ||
    typeof published !== "string" ||
    !Number.isFinite(Date.parse(published)) ||
    typeof prerelease !== "boolean"
  )
    throw new Error("Unexpected GitHub release data");
  // The first non-heading lines are the start of the existing GitHub release notes.
  const summary =
    typeof body === "string"
      ? body
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith("#"))
          .join("\n")
          .slice(0, 800)
      : "";
  const title =
    typeof name === "string" && name.trim() && name.trim() !== tag
      ? name.trim().slice(0, 200)
      : undefined;
  return {
    id,
    tag,
    ...(title && { name: title }),
    published,
    prerelease,
    summary,
    download: releaseDownload(assets),
  };
}

type Page = { releases: Release[]; etag: string | null; next: string | null };

export function releasePoller(repository: string, store: Store, get = fetch) {
  const url = new URL(
    `https://api.github.com/repos/${repository}/releases?per_page=100`,
  );
  let cachedPages = new Map<string, Page>();
  let rateLimitedUntil = 0;

  return async function poll() {
    if (Date.now() < rateLimitedUntil) return;
    const pages = new Map<string, Page>();
    let next: string | null = url.href;
    while (next) {
      const address = new URL(next);
      if (
        address.origin !== url.origin ||
        !/^\/(?:repositories\/\d+|repos\/[a-z\d_.-]+\/[a-z\d_.-]+)\/releases$/i.test(
          address.pathname,
        ) ||
        pages.has(next)
      )
        throw new Error("Unexpected GitHub pagination link");

      const cached = cachedPages.get(next);
      const headers = new Headers({
        Accept: "application/vnd.github+json",
        "User-Agent": "PrintBench-Benchy",
      });
      if (cached?.etag) headers.set("If-None-Match", cached.etag);
      const response = await get(address, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      let page: Page;
      if (response.status === 304 && cached) {
        page = cached;
      } else {
        if (!response.ok) {
          const retryAfter = response.headers.get("retry-after");
          const reset = response.headers.get("x-ratelimit-reset");
          if (retryAfter && /^\d+$/.test(retryAfter)) {
            rateLimitedUntil = Date.now() + Number(retryAfter) * 1000;
          } else if (
            reset &&
            response.headers.get("x-ratelimit-remaining") === "0"
          ) {
            rateLimitedUntil = Number(reset) * 1000;
          }
          throw Object.assign(new Error("GitHub releases request failed"), {
            status: response.status,
          });
        }
        const data: unknown = await response.json();
        if (!Array.isArray(data))
          throw new Error("Expected a list of GitHub releases");
        page = {
          releases: data
            .map(parseRelease)
            .filter((item): item is Release => item !== null),
          etag: response.headers.get("etag"),
          next:
            /<([^>]+)>; rel="next"/.exec(
              response.headers.get("link") ?? "",
            )?.[1] ?? null,
        };
      }
      pages.set(next, page);
      next = page.next;
    }

    const releases = [...pages.values()]
      .flatMap((page) => page.releases)
      .sort(
        (left, right) =>
          Date.parse(left.published) - Date.parse(right.published),
      );
    const result = store.observeReleases(repository, releases);
    cachedPages = pages;
    if (!result.initialized || result.queued)
      log("info", "release_poll", result);
    return result;
  };
}
