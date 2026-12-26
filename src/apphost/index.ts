import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Build } from "../builder";
import { fromBase64, toBase64 } from "../shared/base64";
import { alarmRetries, appDataBinding, appDataModule, appDataWrapper, platformEnvPrefix, ringMethod, ringOutcomes, type Ring, type RingAnswer, type RingOutcome } from "./app-data";
import { assetResponse, type AppAssets } from "./assets";
import { longestSecret, maxSecrets, secretProblem, withoutSecrets } from "./secrets";
import type { Secret } from "../shared/secret";
import type { AppLogEntry, Slot } from "../shared/app-logs";

export type { AppLogEntry, Slot };

/** Where a Preview sign-in link opens: the Preview pane's frame, or a tab of its own. */
export type SignInDestination = "iframe" | "document";

/** A request the Agent sends the Preview. */
export interface PreviewRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

/** What came back from a request the Agent sent the Preview. */
export interface PreviewExchange {
  status: number;
  /** By name. set-cookie has each cookie on a line of its own. */
  headers: Record<string, string>;
  body: string;
  /** Whether the body was cut short. */
  truncated: boolean;
  /** Set when the Preview didn't answer, so the status is the app host's own. */
  unanswered?: true;
}

const runnableFields = [
  "hash",
  "mainModule",
  "modules",
  "compatibilityDate",
  "compatibilityFlags",
  "vars",
  "assets",
  "assetManifest",
  "assetSettings",
  "durableObjects",
] as const;

/** The part of a Build that runs, which the Workspace gives its app host. */
export type RunnableBuild = Pick<Build, (typeof runnableFields)[number]>;

/** A Build's runnable part, without its report. */
export function runnable(build: Build): RunnableBuild {
  return Object.fromEntries(runnableFields.map((field) => [field, build[field]])) as RunnableBuild;
}

/** A Build as the app host keeps it. Builds kept before ticket 09 have no assets, and before ticket 11 no Durable Object bindings. */
type KeptBuild = Omit<RunnableBuild, keyof AppAssets | "durableObjects"> & Partial<Pick<RunnableBuild, keyof AppAssets | "durableObjects">>;

/** A Build as build_chunks holds it, in JSON, each asset that isn't text as base64 (#110). A KeptBuild has those as bytes. */
type BuildAsJson = Omit<KeptBuild, "assets"> & { assets?: Record<string, string | { base64: string }> };

/** The assets, with each one that isn't text changed by `change`. */
function mapAssets<From, To>(assets: Record<string, string | From>, change: (content: From) => To): Record<string, string | To> {
  return Object.fromEntries(Object.entries(assets).map(([path, content]) => [path, typeof content === "string" ? content : change(content)]));
}

/** The Build the Preview took last, and the id of the last log line before it, or before the Secrets last changed, if later. */
interface PreviewLogsFrom {
  hash: string;
  afterLine: number;
}

/** The Deployment: the hash of the Build it runs, and when the Developer published it. */
interface PublishedBuild {
  hash: string;
  /** ISO 8601. */
  publishedAt: string;
}

// Limits on app code, so a runaway app can't burn through the account's
// quota. Outbound requests are otherwise unrestricted (ticket 08).
export const appLimits = { cpuMs: 10_000, subRequests: 50 };
// Used when an app's wrangler.jsonc has no compatibility date.
export const fallbackCompatibilityDate = "2026-10-01";
const logsKept = 500;
// How many of the errors `serve` logged are remembered until the tail reports them, and for how long, as it never reports some.
const errorsAwaitingTail = 50;
const awaitingTailMs = 30_000;
const logLineLength = 2_000;
const previewBodyShown = 20_000;
// SQLite's rows hold at most 2 MB; a UTF-8 character takes up to 3 bytes.
const chunkCharacters = 500_000;
// The paths the app host keeps for itself on a Preview. App code never sees them.
const reservedPaths = "/__jigworks/";
export const browserErrorsPath = `${reservedPaths}errors`;
export const signInPath = `${reservedPaths}sign-in`;
// The Preview's own session cookie (ADR 0013), which app code never sees or sets.
export const sessionCookie = "__Host-jigworks-preview";
const signInSeconds = 60;
const sessionSeconds = 8 * 60 * 60;
const unsafeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const notReady = "The Preview starts after the Workspace's first successful Build.";
const notPublished = "This app hasn't been published yet.";
const failed = "This app ran into a problem.";
// The Deployment's copy of its Build, kept in build_chunks under this name
// rather than its hash, so no later Build can change it.
const deploymentCopy = "deployment";
// How long a replaced or removed secret's value is still hidden from the Agent (ADR 0016).
const retiredSecretsKeptMs = 60 * 60 * 1000;
// How long the Agent's request to the Preview waits for its response, all of it.
const previewWaitSeconds = 10;
// When the app host wakes an instance again whose ring ran past its deadline, or that was still ringing (ADR 0021).
const unansweredWakeMs = 60 * 1000;
// The furthest ahead the app host sets its own alarm, so an app's alarm years away can't make it fail.
const longestWakeMs = 365 * 24 * 60 * 60 * 1000;
// How many instances' alarms the app host rings at once, so one slow alarm() can't hold up the rest.
const ringsAtOnce = 5;

/** A row of the alarms table: a wake for one instance (ADR 0021). */
type AlarmRow = {
  version: number;
  misses: number;
  slot: Slot;
  binding: string;
  id: string;
  name: string | null;
};

/**
 * One per app, named by its label (`<slug>-<random>`): the Workspace's
 * Preview and its Deployment (ADR 0009). It keeps the Build each one runs,
 * runs it on a Dynamic Worker, and keeps their logs.
 *
 * Access lets Preview hostnames through (ADR 0013), so the app host is the
 * Preview's gate: it opens the Preview only with a session from one of its
 * own single-use sign-in links, which the platform mints for the Workspace's
 * Developer. The platform Worker checks Access for the Deployment.
 */
export class AppHost extends DurableObject<Env> {
  // The Builds the Preview and the Deployment run, by their names in build_chunks, once read.
  private loaded = new Map<string, KeptBuild>();
  // The facets started since this object started, which new code must stop.
  private running = new Set<string>();
  // The versions of the alarms rows being rung, and their instances' facets (ADR 0021).
  private ringing = new Map<number, string>();
  private tablesReady = false;
  // The latest errors `serve` logged, which the tail then reports as well.
  private thrown: { slot: Slot; message: string; at: number }[] = [];

  /** The Workspace this app belongs to, or null before it has one. */
  workspaceId(): string | null {
    return this.ctx.storage.kv.get<string>("workspace") ?? null;
  }

  /**
   * Takes a Workspace's latest successful Build as the Preview. A label
   * belongs to one Workspace for as long as it lasts, so another Workspace's
   * Build is refused: its Workspace then picks a new label.
   */
  receiveBuild(workspaceId: string, label: string, build: RunnableBuild): { accepted: boolean } {
    if (!this.claim(workspaceId, label)) return { accepted: false };
    const kv = this.ctx.storage.kv;
    const previous = kv.get<string>("preview");
    if (previous === build.hash) return { accepted: true };
    const text = JSON.stringify({ ...build, assets: mapAssets(build.assets, (bytes) => ({ base64: toBase64(new Uint8Array(bytes)) })) });
    this.ctx.storage.transactionSync(() => {
      if (previous) this.forget(previous);
      for (let part = 0; part * chunkCharacters < text.length; part++) {
        const body = text.slice(part * chunkCharacters, (part + 1) * chunkCharacters);
        this.sql().exec("INSERT OR REPLACE INTO build_chunks (hash, part, body) VALUES (?, ?, ?)", build.hash, part, body);
      }
      kv.put("preview", build.hash);
      // Where the new Build's logs start (see `problemsSince`).
      // deferred: a log line from the old Build that arrives after this counts as the new Build's; tag lines with their Build if that misleads the Agent.
      kv.put<PreviewLogsFrom>("preview:logs-from", { hash: build.hash, afterLine: this.lastLogLine() });
      // So the Preview's instances pick up the new code, their data kept.
      this.abortFacets("preview");
    });
    return { accepted: true };
  }

  /** The hash of the Build the Preview runs, or null before the first successful Build. */
  previewHash(): string | null {
    return this.ctx.storage.kv.get<string>("preview") ?? null;
  }

  /**
   * Copies the Build the Preview runs to the Deployment, until the Developer
   * publishes again (ADR 0006). It replaces only the Deployment whose Build
   * is `replaces`, or none, so a page that's out of date can't replace a
   * Deployment its Developer hasn't seen.
   */
  publish(
    workspaceId: string,
    replaces: string | null,
  ): { ok: true; published: PublishedBuild } | { ok: false; reason: "unbuilt" | "changed" } {
    const hash = this.previewHash();
    if (this.workspaceId() !== workspaceId || !hash) return { ok: false, reason: "unbuilt" };
    if ((this.published()?.hash ?? null) !== replaces) return { ok: false, reason: "changed" };
    const published: PublishedBuild = { hash, publishedAt: new Date().toISOString() };
    this.ctx.storage.transactionSync(() => {
      this.forget(deploymentCopy);
      this.sql().exec(
        "INSERT INTO build_chunks (hash, part, body) SELECT ?, part, body FROM build_chunks WHERE hash = ?",
        deploymentCopy,
        hash,
      );
      this.ctx.storage.kv.put("deployment", published);
      this.abortFacets("deployment");
    });
    return { ok: true, published };
  }

  /**
   * Adds or replaces one of the app's secrets, which reaches its env in the
   * Preview and the Deployment at once (ADR 0016).
   */
  async setSecret(workspaceId: string, label: string, name: string, value: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
    const problem = secretProblem(name, value);
    if (problem) return { ok: false, error: problem };
    if (!this.claim(workspaceId, label)) return { ok: false, error: "The app's label belongs to another Workspace." };
    // The binding's stand-in would take the name in env, so the app couldn't read the secret.
    if ((["preview", "deployment"] as const).some((slot) => Object.hasOwn(this.buildIn(slot)?.durableObjects ?? {}, name))) {
      return { ok: false, error: `The app has a Durable Object binding named ${name}. Give the secret another name.` };
    }
    const sql = this.sql();
    if (sql.exec<{ others: number }>("SELECT COUNT(*) AS others FROM secrets WHERE name != ?", name).one().others >= maxSecrets) {
      return { ok: false, error: `A Workspace can have up to ${maxSecrets} secrets.` };
    }
    await this.retireSecret(name);
    sql.exec("INSERT OR REPLACE INTO secrets (name, value, updated_at) VALUES (?, ?, ?)", name, value, new Date().toISOString());
    this.secretsChanged();
    return { ok: true };
  }

  /** Removes one of the app's secrets, from the Preview's env and the Deployment's at once. */
  async removeSecret(workspaceId: string, name: string): Promise<void> {
    if (this.workspaceId() !== workspaceId) return;
    await this.retireSecret(name);
    this.sql().exec("DELETE FROM secrets WHERE name = ?", name);
    this.secretsChanged();
  }

  /** The app's secrets' names, never their values. */
  secretNames(): Secret[] {
    if (this.workspaceId() === null) return [];
    return this.sql()
      .exec<{ name: string; updated_at: string }>("SELECT name, updated_at FROM secrets ORDER BY name")
      .toArray()
      .map(({ name, updated_at }) => ({ name, updatedAt: updated_at }));
  }

  /** The Deployment, or null before the first publish. */
  published(): PublishedBuild | null {
    return this.ctx.storage.kv.get<PublishedBuild>("deployment") ?? null;
  }

  /**
   * Deletes the app with its Workspace (ADR 0009): its Preview and
   * Deployment, their Builds, data and logs, sign-in links and sessions.
   */
  async remove(workspaceId: string): Promise<void> {
    if (this.workspaceId() !== workspaceId) return;
    // Each instance's storage is its own, and deleteAll() isn't documented to reach it.
    for (const { name } of this.sql().exec<{ name: string }>("SELECT name FROM facets")) this.ctx.facets.delete(name);
    await this.ctx.storage.deleteAll();
    this.loaded.clear();
    this.running.clear();
    this.tablesReady = false;
  }

  /**
   * A single-use link that signs the Workspace's Developer in to the Preview
   * and then shows `to`. It works once, within a minute, and only opened the
   * way it was meant for: in the Preview pane's frame, or in a tab.
   */
  mintSignIn(workspaceId: string, label: string, destination: SignInDestination, to: string): string | null {
    if (!this.claim(workspaceId, label)) return null;
    const token = randomToken();
    const sql = this.sql();
    sql.exec("DELETE FROM sign_ins WHERE expires_at <= ?", Date.now());
    sql.exec(
      "INSERT INTO sign_ins (token, destination, path, expires_at) VALUES (?, ?, ?, ?)",
      token,
      destination,
      safePath(to),
      Date.now() + signInSeconds * 1000,
    );
    return `https://${previewHost(label, this.env.APPS_DOMAIN)}${signInPath}?t=${token}`;
  }

  /**
   * A request for the Preview, or for the Deployment once the platform
   * Worker has checked Access. The Preview needs a session of its own.
   */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const slot = slotOf(url.hostname);
    if (this.workspaceId() === null) return new Response("There's no app here.", { status: 404 });
    // The platform Worker has checked Access for the Deployment.
    if (slot === "deployment") return refuseOtherApps(request, url) ?? this.serve(request, slot, false);

    if (url.pathname === signInPath) return this.signInWithLink(request, url);
    const session = this.sessionOf(request);
    if (!session) return this.signedOut(request, url);
    return refuseOtherApps(request, url) ?? this.serve(request, slot, session.destination === "iframe");
  }

  /**
   * Sends the Preview a request for the Agent, as a browser would, and
   * returns what came back: the start of the body only, read no further.
   * It waits `waitSeconds` for the whole answer.
   */
  async requestPreview(init: PreviewRequest, waitSeconds = previewWaitSeconds): Promise<PreviewExchange> {
    const label = this.ctx.storage.kv.get<string>("label");
    if (!label) return { status: 503, headers: {}, body: notReady, truncated: false, unanswered: true };
    const path = init.path.startsWith("/") ? init.path : `/${init.path}`;
    const deadline = Date.now() + waitSeconds * 1000;
    const response = await beforeDeadline(this.serve(
      new Request(`https://${previewHost(label, this.env.APPS_DOMAIN)}${path}`, {
        method: init.method,
        headers: init.headers,
        body: init.body && init.method !== "GET" && init.method !== "HEAD" ? init.body : undefined,
        // A redirect comes back as the app sent it, Set-Cookie and all, as a browser's first request sees it.
        redirect: "manual",
      }),
      "preview",
      false,
    ), deadline);
    if (!response) {
      return { status: 504, headers: {}, body: `The Preview didn't answer within ${waitSeconds} seconds.`, truncated: false, unanswered: true };
    }
    // The Agent never reads a secret's value (ADR 0016). The body is read
    // past where it's cut by the longest value, so a value across the cut is
    // hidden whole.
    let read: { body: string; truncated: boolean };
    try {
      read = await readUpTo(response, previewBodyShown + longestSecret(this.secretsToHide()), deadline);
    } catch (error) {
      read = { body: `The Preview's answer broke off: ${error instanceof Error ? error.message : String(error)}`, truncated: true };
    }
    // Read again after the answer, which may have taken long enough for a
    // secret to change. The old value is kept as a retired one.
    const secrets = this.secretsToHide();
    const body = withoutSecrets(read.body, secrets, previewBodyShown);
    return {
      status: response.status,
      headers: Object.fromEntries(
        [...new Set(response.headers.keys())].map((name) => {
          const values = name === "set-cookie" ? response.headers.getSetCookie() : [response.headers.get(name)!];
          return [name, values.map((value) => withoutSecrets(value, secrets)).join("\n")];
        }),
      ),
      body,
      truncated: read.truncated || body.length < withoutSecrets(read.body, secrets).length,
    };
  }

  /** Adds lines to a slot's logs, keeping only the newest. */
  log(slot: Slot, source: AppLogEntry["source"], entries: { level: string; message: string }[]): void {
    // A request still running when the app was deleted logs afterwards.
    if (this.workspaceId() === null) return;
    const at = new Date().toISOString();
    const sql = this.sql();
    // Kept without secrets' values, as the Agent reads the logs (ADR 0016).
    const secrets = this.secretsToHide();
    for (const { level, message } of entries) {
      const kept = withoutSecrets(message, secrets, logLineLength);
      sql.exec("INSERT INTO logs (at, slot, source, level, message) VALUES (?, ?, ?, ?, ?)", at, slot, source, level, kept);
    }
    sql.exec("DELETE FROM logs WHERE slot = ? AND id NOT IN (SELECT id FROM logs WHERE slot = ? ORDER BY id DESC LIMIT ?)", slot, slot, logsKept);
  }

  /** Adds what an app's tail reports, but for the errors `serve` has logged, which it logs itself as the tail hears nothing from a Worker that can't start. */
  logFromTail(slot: Slot, entries: { level: string; message: string }[]): void {
    this.thrown = this.thrown.filter(({ at }) => at > Date.now() - awaitingTailMs);
    const unlogged = entries.filter(({ level, message }) => {
      const logged = level === "exception" ? this.thrown.findIndex((error) => error.slot === slot && error.message === message) : -1;
      if (logged !== -1) this.thrown.splice(logged, 1);
      return logged === -1;
    });
    if (unlogged.length > 0) this.log(slot, "server", unlogged);
  }

  /** A slot's newest log lines, oldest first. */
  logs(slot: Slot, limit = 100): AppLogEntry[] {
    if (this.workspaceId() === null) return [];
    return this.sql()
      .exec<{ at: string; slot: Slot; source: AppLogEntry["source"]; level: string; message: string }>(
        "SELECT at, slot, source, level, message FROM (SELECT * FROM logs WHERE slot = ? ORDER BY id DESC LIMIT ?) ORDER BY id",
        slot,
        Math.min(Math.max(limit, 1), logsKept),
      )
      .toArray();
  }

  /**
   * The Preview's errors and warnings since it took Build `hash`, or since
   * its Secrets last changed, if later, oldest first: every log line but
   * plain `log`, `info` and `debug` ones. Null when
   * the Preview runs another Build, or took this one before it kept where
   * its logs start.
   */
  problemsSince(hash: string): AppLogEntry[] | null {
    const from = this.ctx.storage.kv.get<PreviewLogsFrom>("preview:logs-from");
    if (this.workspaceId() === null || from?.hash !== hash) return null;
    return this.sql()
      .exec<{ at: string; slot: Slot; source: AppLogEntry["source"]; level: string; message: string }>(
        "SELECT at, slot, source, level, message FROM logs WHERE slot = 'preview' AND id > ? AND level NOT IN ('log', 'info', 'debug') ORDER BY id",
        from.afterLine,
      )
      .toArray();
  }

  /**
   * Gives an unclaimed label to a Workspace, and says whether the label is
   * that Workspace's. Tables are made only once an app exists, so a request
   * for a made-up hostname leaves nothing behind.
   */
  private claim(workspaceId: string, label: string): boolean {
    const owner = this.workspaceId();
    if (owner !== null) return owner === workspaceId;
    this.ctx.storage.kv.put("workspace", workspaceId);
    this.ctx.storage.kv.put("label", label);
    return true;
  }

  private sql(): SqlStorage {
    if (!this.tablesReady) {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS build_chunks (hash TEXT NOT NULL, part INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (hash, part));
        CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, slot TEXT NOT NULL, source TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sign_ins (token TEXT PRIMARY KEY, destination TEXT NOT NULL, path TEXT NOT NULL, expires_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, destination TEXT NOT NULL, expires_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS facets (name TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS retired_secrets (name TEXT NOT NULL, value TEXT NOT NULL, retired_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS alarms (version INTEGER PRIMARY KEY AUTOINCREMENT, slot TEXT NOT NULL, binding TEXT NOT NULL, id TEXT NOT NULL, name TEXT, at INTEGER NOT NULL, misses INTEGER NOT NULL DEFAULT 0, UNIQUE (slot, binding, id));
      `);
      // An alarms table made before retries (#146) counts the wakes its instances couldn't answer too.
      if (!this.ctx.storage.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'alarms'").one().sql.includes("misses")) {
        this.ctx.storage.sql.exec("ALTER TABLE alarms ADD COLUMN misses INTEGER NOT NULL DEFAULT 0");
      }
      this.tablesReady = true;
    }
    return this.ctx.storage.sql;
  }

  /**
   * Swaps a sign-in link for a session, once. The redirect takes the token
   * out of the address bar. In the pane's frame the cookie is partitioned,
   * because browsers keep a cross-site frame's cookies apart; in a tab it's
   * the Preview's own (ADR 0013).
   */
  private signInWithLink(request: Request, url: URL): Response {
    const token = url.searchParams.get("t") ?? "";
    const sql = this.sql();
    const signIn = sql
      .exec<{ destination: SignInDestination; path: string; expires_at: number }>(
        "SELECT destination, path, expires_at FROM sign_ins WHERE token = ?",
        token,
      )
      .toArray()[0];
    if (signIn) sql.exec("DELETE FROM sign_ins WHERE token = ?", token);
    const openedAs = request.headers.get("Sec-Fetch-Dest");
    if (!signIn || signIn.expires_at <= Date.now() || openedAs !== signIn.destination) {
      return new Response("This sign-in link has expired or was already used. Open the Preview from the Workspace page again.", {
        status: 403,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const id = randomToken();
    sql.exec("DELETE FROM sessions WHERE expires_at <= ?", Date.now());
    sql.exec("INSERT INTO sessions (id, destination, expires_at) VALUES (?, ?, ?)", id, signIn.destination, Date.now() + sessionSeconds * 1000);
    const attributes =
      signIn.destination === "iframe" ? "SameSite=None; Partitioned" : "SameSite=Lax";
    return new Response(null, {
      status: 303,
      headers: {
        Location: signIn.path,
        "Cache-Control": "no-store",
        "Set-Cookie": `${sessionCookie}=${id}; Path=/; Secure; HttpOnly; ${attributes}; Max-Age=${sessionSeconds}`,
      },
    });
  }

  private sessionOf(request: Request): { destination: SignInDestination } | null {
    const id = sessionCookieOf(request);
    if (!id) return null;
    const session = this.sql()
      .exec<{ destination: SignInDestination }>("SELECT destination FROM sessions WHERE id = ? AND expires_at > ?", id, Date.now())
      .toArray()[0];
    return session ?? null;
  }

  /**
   * Without a session: a page opened in a tab goes through the platform,
   * which is behind Access and sends it back with a sign-in link; the pane's
   * frame tells the platform's page to make a new link; anything else is refused.
   */
  private signedOut(request: Request, url: URL): Response {
    const platform = this.env.PLATFORM_ORIGIN;
    const openedAs = request.headers.get("Sec-Fetch-Dest");
    if (openedAs === "document" && request.method === "GET") {
      const signIn = new URL("/preview-sign-in", platform);
      signIn.searchParams.set("host", url.hostname);
      signIn.searchParams.set("to", url.pathname + url.search);
      return new Response(null, { status: 303, headers: { Location: signIn.href, "Cache-Control": "no-store" } });
    }
    if (openedAs === "iframe") {
      const page = `<!doctype html><meta charset="utf-8"><title>Signing in</title><p>Signing in to the Preview…</p><script>parent.postMessage({ type: "jigworks:preview-signed-out" }, ${JSON.stringify(platform)});</script>`;
      return new Response(page, {
        status: 401,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": `frame-ancestors ${platform}`,
        },
      });
    }
    return new Response("Open the Preview from the Workspace page to sign in.", { status: 401 });
  }

  /** Runs the request through the slot's Build. `inFrame` says it came from the Preview pane's frame. */
  private async serve(request: Request, slot: Slot, inFrame: boolean): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === browserErrorsPath && slot === "preview") return this.receiveBrowserErrors(request);
    if (pathname.startsWith(reservedPaths)) return new Response("Not found.", { status: 404 });
    const build = this.buildIn(slot);
    if (!build) return slot === "preview" ? new Response(notReady, { status: 503 }) : new Response(notPublished, { status: 404 });
    const asset = assetResponse(request, build);
    if (asset) return this.fromApp(asset, slot, inFrame);

    let response: Response;
    try {
      response = await this.workerOf(slot, build).getEntrypoint().fetch(forApp(request));
    } catch (error) {
      const message = described(error);
      this.log(slot, "server", [{ level: "exception", message }]);
      this.thrown = [...this.thrown, { slot, message, at: Date.now() }].slice(-errorsAwaitingTail);
      // The error is for the Preview's Developer and the Agent. A Deployment's visitors learn only that it failed.
      return new Response(slot === "preview" ? `The app threw an error: ${message}` : failed, { status: 500 });
    }
    return this.fromApp(response, slot, inFrame);
  }

  /** The Build the slot runs, or null before there is one. */
  private buildIn(slot: Slot): KeptBuild | null {
    const name = slot === "preview" ? this.previewHash() : this.published() && deploymentCopy;
    return name ? this.buildOf(name) : null;
  }

  /** The Build kept in build_chunks under `name`: the Preview's hash, or the Deployment's copy. */
  private buildOf(name: string): KeptBuild {
    let build = this.loaded.get(name);
    if (!build) {
      const parts = this.sql().exec<{ body: string }>("SELECT body FROM build_chunks WHERE hash = ? ORDER BY part", name).toArray();
      const kept = JSON.parse(parts.map(({ body }) => body).join("")) as BuildAsJson;
      build = { ...kept, assets: kept.assets && mapAssets(kept.assets, ({ base64 }) => fromBase64(base64).buffer) };
      this.loaded.set(name, build);
    }
    return build;
  }

  private forget(name: string): void {
    this.sql().exec("DELETE FROM build_chunks WHERE hash = ?", name);
    this.loaded.delete(name);
  }

  /**
   * The slot's Build on a Dynamic Worker. With Durable Object bindings, the
   * app is loaded through a module that gives it them (`app-data.ts`).
   */
  private workerOf(slot: Slot, build: KeptBuild): WorkerStub {
    const label = this.ctx.storage.kv.get<string>("label")!;
    const durableObjects = build.durableObjects ?? {};
    const withData = Object.keys(durableObjects).length > 0;
    // A change of secrets makes a new Worker, with the new env.
    return this.env.LOADER.get(`app:${label}:${slot}:${build.hash}:${this.secretsVersion()}`, async () => ({
      compatibilityDate: build.compatibilityDate ?? fallbackCompatibilityDate,
      compatibilityFlags: build.compatibilityFlags,
      mainModule: withData ? appDataModule : build.mainModule,
      modules: {
        ...(build.modules as WorkerLoaderWorkerCode["modules"]),
        ...(withData && { [appDataModule]: appDataWrapper(build.mainModule, durableObjects) }),
      },
      env: {
        ...build.vars,
        ...this.secrets(),
        ...(withData && { [appDataBinding]: this.ctx.exports.AppData({ props: { label, slot } }) }),
      },
      limits: appLimits,
      tails: [this.ctx.exports.AppTail({ props: { label, slot } })],
    }));
  }

  /**
   * Calls a method of one of the slot's Durable Object instances, `fetch`
   * included, for the app's binding. `name` is the instance's name, if the
   * app reached it by name.
   */
  async callFacet(slot: Slot, binding: string, id: string, name: string | null, method: string, args: unknown[]): Promise<unknown> {
    // The platform's own methods, such as the one that rings an alarm, are only the app host's to call.
    if (method.startsWith(platformEnvPrefix)) throw new TypeError(`The RPC receiver does not implement the method "${method}".`);
    const facet = this.facet(slot, binding, id, name) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    return facet[method]!(...args);
  }

  /** Whether the slot's Build has the Durable Object binding. */
  private hasBinding(slot: Slot, binding: string): boolean {
    return Object.hasOwn(this.buildIn(slot)?.durableObjects ?? {}, binding);
  }

  /** The slot's Build, unless it lacks `binding` or the ID isn't one. */
  private checkInstance(slot: Slot, binding: string, id: string): KeptBuild {
    if (!this.hasBinding(slot, binding)) throw new Error(`The app has no Durable Object binding named ${binding}.`);
    if (!/^[0-9a-f]{64}$/.test(id)) throw new TypeError(`Invalid Durable Object ID: ${id}`);
    return this.buildIn(slot)!;
  }

  /**
   * One of the slot's Durable Object instances, running as a facet named by
   * the slot, the binding and the instance's ID, so the Preview's data and
   * the Deployment's never meet (ADR 0015).
   */
  private facet(slot: Slot, binding: string, id: string, name: string | null): Fetcher {
    const build = this.checkInstance(slot, binding, id);
    const facetName = `${slot}:${binding}:${id}`;
    this.sql().exec("INSERT OR IGNORE INTO facets (name) VALUES (?)", facetName);
    this.running.add(facetName);
    const worker = this.workerOf(slot, build);
    return this.ctx.facets.get(facetName, () => ({
      // The instance learns which it is from ctx.props, to tell the app host about its alarm.
      class: worker.getDurableObjectClass(build.durableObjects![binding]!, { props: { binding, id, name } }),
      // An ID of the instance's own, with its name if the app reached it by
      // name, as ctx.id.name gives. A namespace's ID carries the name.
      id: name === null ? id : this.env.APP_HOSTS.idFromName(name),
    }));
  }

  /** The app's secrets, name to value. */
  private secrets(): Record<string, string> {
    const rows = this.sql().exec<{ name: string; value: string }>("SELECT name, value FROM secrets").toArray();
    return Object.fromEntries(rows.map(({ name, value }) => [name, value]));
  }

  /**
   * The values to hide from the Agent: the secrets' own, and for an hour
   * those replaced or removed, which a request that started before the
   * change can still log or answer with.
   */
  private secretsToHide(): [string, string][] {
    const sql = this.sql();
    sql.exec("DELETE FROM retired_secrets WHERE retired_at < ?", Date.now() - retiredSecretsKeptMs);
    return [
      ...Object.entries(this.secrets()),
      ...sql.exec<{ name: string; value: string }>("SELECT name, value FROM retired_secrets").toArray().map(({ name, value }) => [name, value] as [string, string]),
    ];
  }

  private async retireSecret(name: string): Promise<void> {
    this.sql().exec("INSERT INTO retired_secrets (name, value, retired_at) SELECT name, value, ? FROM secrets WHERE name = ?", Date.now(), name);
    // So the value goes after an hour even if nothing else happens.
    await this.wakeNext();
  }

  /**
   * Keeps the time an instance's alarm is due, so the app host wakes it then
   * (ADR 0021). The instance tells the app host first, through `AppData`, and
   * then writes the time this answers with in its own storage: no sooner
   * than the minimum interval, so no app can run constantly. The row only
   * wakes: the instance decides whether to ring.
   */
  async keepAlarm(slot: Slot, binding: string, id: string, name: string | null, time: number): Promise<number> {
    if (this.workspaceId() === null) throw new Error("There's no app here.");
    this.checkInstance(slot, binding, id);
    if (typeof time !== "number" || !Number.isFinite(time)) throw new TypeError("An alarm's time must be a number.");
    const at = Math.max(time, Date.now() + this.env.APP_ALARM_MIN_INTERVAL_MS);
    const sql = this.sql();
    const row = sql.exec<{ version: number; at: number }>("SELECT version, at FROM alarms WHERE slot = ? AND binding = ? AND id = ?", slot, binding, id).toArray()[0];
    const cap = this.env.APP_ALARMS_PER_SLOT;
    // deferred: a row stays until it's woken, so an alarm set in a call that failed counts until its time; bring such rows forward if apps reach the cap that way.
    if (!row && sql.exec<{ rows: number }>("SELECT COUNT(*) AS rows FROM alarms WHERE slot = ?", slot).one().rows >= cap) {
      throw new Error(
        `The ${slot === "preview" ? "Preview" : "Deployment"} already has alarms set in ${cap.toLocaleString("en-GB")} Durable Object instances, the most it can have, so setAlarm() can't set another. Set alarms in fewer instances, such as one that keeps a list of times and sets its alarm for the next.`,
      );
    }
    // The earlier of the two, as a new version, so a ring that's under way
    // doesn't replace it. The instance may not keep the new time: its call
    // can still fail. An early wake is only answered with the instance's own
    // time. A row being rung is replaced: its answer would be lost to the new
    // version, so an alarm() that sets the next would be woken again at once.
    const kept = row && !this.ringing.has(row.version) ? Math.min(row.at, at) : at;
    sql.exec("INSERT OR REPLACE INTO alarms (slot, binding, id, name, at) VALUES (?, ?, ?, ?, ?)", slot, binding, id, name, kept);
    await this.wakeNext();
    return at;
  }

  /**
   * An instance's `deleteAlarm`, before it deletes the alarm in its own
   * storage: its row wakes it at the minimum interval, which finds no alarm,
   * so the row goes and no longer counts toward the cap. If the call that
   * deletes fails, the wake finds the alarm and keeps it.
   */
  async alarmDeleted(slot: Slot, binding: string, id: string): Promise<void> {
    if (this.workspaceId() === null) throw new Error("There's no app here.");
    this.checkInstance(slot, binding, id);
    // Not sooner, even for a row that's due, so the call has committed before the wake.
    const at = Date.now() + this.env.APP_ALARM_MIN_INTERVAL_MS;
    this.sql().exec("UPDATE alarms SET at = ? WHERE slot = ? AND binding = ? AND id = ?", at, slot, binding, id);
    await this.wakeNext();
  }

  /** Wakes the instances whose alarms are due, and forgets the retired values past their hour. */
  override async alarm(): Promise<void> {
    const sql = this.sql();
    sql.exec("DELETE FROM retired_secrets WHERE retired_at <= ?", Date.now() - retiredSecretsKeptMs);
    const lastStart = Date.now() + this.env.APP_ALARM_RING_DEADLINE_MS;
    const due = sql
      .exec<AlarmRow>("SELECT version, misses, slot, binding, id, name FROM alarms WHERE at <= ? ORDER BY at", Date.now())
      .toArray();
    // No ring starts once the wake has run for the deadline, so a wake ends
    // within two, however long the backlog. The rest are still due, so the
    // app host wakes again at once.
    const ringEach = async () => {
      for (let row = due.shift(); row && Date.now() < lastStart; row = due.shift()) {
        // The Workspace was deleted meanwhile: nothing of the app may be written again.
        if (this.workspaceId() === null) return;
        await this.ring(row);
      }
    };
    await Promise.all(Array.from({ length: ringsAtOnce }, ringEach));
    if (this.workspaceId() === null) return;
    await this.wakeNext();
  }

  /**
   * Wakes one instance. It answers with its alarm's time now, which replaces
   * the row, unless the instance set its alarm again meanwhile. An instance
   * that couldn't answer is woken again later. One that doesn't answer by the
   * deadline rings on, within the app's limits, and its answer is kept when
   * it comes. It's woken again later too, in case the answer never comes, as
   * when the app host restarts, but an instance isn't rung while it's still
   * ringing, even for a next alarm it has set.
   */
  private async ring(row: AlarmRow): Promise<void> {
    const { version, slot, binding, id, name } = row;
    // The binding has gone from the slot's code, so the instance can't run.
    if (!this.hasBinding(slot, binding)) {
      this.sql().exec("DELETE FROM alarms WHERE version = ?", version);
      return;
    }
    const wokenAt = Date.now();
    const deadlineMs = this.env.APP_ALARM_RING_DEADLINE_MS;
    const later = () => this.sql().exec("UPDATE alarms SET at = ? WHERE version = ?", Date.now() + unansweredWakeMs, version);
    const instance = `${slot}:${binding}:${id}`;
    if ([...this.ringing.values()].includes(instance)) {
      later();
      return;
    }
    this.ringing.set(version, instance);
    let kept = false;
    const answered = (async () => {
      try {
        const facet = this.facet(slot, binding, id, name) as unknown as Record<string, (retryBaseMs: number) => Promise<RingAnswer | null>>;
        // A failing alarm() is retried a minimum interval later at first.
        return { answer: await facet[ringMethod]!(this.env.APP_ALARM_MIN_INTERVAL_MS), problem: null };
      } catch (error) {
        return { answer: null, problem: `couldn't ring: ${described(error)}` };
      } finally {
        this.ringing.delete(version);
      }
    })().then((result) => {
      kept = true;
      this.keepAnswer(row, wokenAt, result);
    });
    await beforeDeadline(answered, wokenAt + deadlineMs);
    // An answer that came as the deadline passed has been kept.
    if (kept || this.workspaceId() === null) return;
    this.log(slot, "server", [{ level: "exception", message: `The alarm of ${binding} didn't finish within ${deadlineMs / 1000} seconds.` }]);
    later();
    // Its answer may bring the next wake forward. The app host is kept running
    // for it for one more deadline: later, the row's own wake takes over.
    const rewake = answered.then(() => (this.workspaceId() === null ? undefined : this.wakeNext()));
    this.ctx.waitUntil(beforeDeadline(rewake, Date.now() + deadlineMs).catch(() => {}));
  }

  /**
   * Replaces a rung row with the instance's answer, or wakes it again later
   * if it couldn't answer, with the backoff of a failing alarm(), until it
   * has missed a wake and each of its retries. Each answer, or failure to
   * answer, goes in the slot's logs if the instance rang or couldn't, and in
   * the platform's, with its slot, binding, outcome, retry count and
   * duration, never the instance's name.
   */
  private keepAnswer(
    { version, misses, slot, binding, id }: AlarmRow,
    wokenAt: number,
    { answer, problem }: { answer: Partial<RingAnswer> | null; problem: string | null },
  ): void {
    if (this.workspaceId() === null) return;
    const sql = this.sql();
    const durationMs = Date.now() - wokenAt;
    const record = (outcome: string, retryCount: number | null) =>
      console.log(JSON.stringify({ event: "alarm", workspace: this.workspaceId(), slot, binding, outcome, retryCount, durationMs }));
    const alarmOf = `The alarm of ${binding}`;
    if (problem !== null) {
      // deferred: the instance can't be told, so its own alarm stays, and getAlarm() reads its time, until the app sets or deletes it; clear it as the instance next starts if apps rely on getAlarm() after an outage.
      const dropped = misses >= alarmRetries;
      const wait = this.env.APP_ALARM_MIN_INTERVAL_MS * 2 ** misses;
      const then = dropped ? `It was dropped after ${alarmRetries} retries.` : `It will be woken again in ${inWords(wait)}.`;
      this.log(slot, "server", [{ level: "exception", message: `${sentence(`${alarmOf} ${problem}`)} ${then}` }]);
      if (dropped) sql.exec("DELETE FROM alarms WHERE version = ?", version);
      else sql.exec("UPDATE alarms SET at = ?, misses = misses + 1 WHERE version = ?", Date.now() + wait, version);
      record(dropped ? "dropped" : "unanswered", misses);
      return;
    }
    // The app's code could answer in its place, or put anything in its storage: only a time is one.
    const next = typeof answer?.next === "number" && Number.isFinite(answer.next) ? answer.next : null;
    const rang = ringOf(answer?.rang);
    if (rang === null) record("not-due", null);
    else {
      const { outcome, retryCount, error } = rang;
      const ring = retryCount === 0 ? alarmOf : `${alarmOf} (retry ${retryCount} of ${alarmRetries})`;
      const threw = sentence(`${ring} threw ${error}`);
      const message = {
        rang: `${ring} rang in ${durationMs} ms.`,
        retrying: `${threw} Retry ${retryCount + 1} of ${alarmRetries} ${next === null ? "follows" : `in ${inWords(next - Date.now())}`}.`,
        dropped: error === null ? `${alarmOf} was cut off on retry ${retryCount} of ${alarmRetries}, so it was dropped.` : `${threw} It was dropped after ${alarmRetries} retries.`,
        threw: `${threw} It isn't retried, as alarm() set or deleted its alarm.`,
      }[outcome];
      this.log(slot, "server", [{ level: outcome === "rang" ? "info" : "exception", message }]);
      record(outcome, retryCount);
    }
    if (next === null) sql.exec("DELETE FROM alarms WHERE version = ?", version);
    else {
      // Held to the minimum interval from this wake too, as the app's code can write its alarm without setAlarm.
      const at = Math.max(next, wokenAt + this.env.APP_ALARM_MIN_INTERVAL_MS);
      sql.exec("UPDATE alarms SET at = ?, misses = 0 WHERE version = ?", at, version);
      // A setAlarm during the ring replaced the row, and its call may yet fail: keep the earlier time.
      sql.exec("UPDATE alarms SET at = MIN(at, ?) WHERE slot = ? AND binding = ? AND id = ? AND version != ?", at, slot, binding, id, version);
    }
  }

  /**
   * Sets the app host's own alarm for the earliest due time of the instances'
   * alarms and the retired secrets, or within a year, for a time too far
   * ahead for an alarm.
   */
  private async wakeNext(): Promise<void> {
    const at = this.sql()
      .exec<{ at: number | null }>(
        "SELECT MIN(at) AS at FROM (SELECT at FROM alarms UNION ALL SELECT retired_at + ? AS at FROM retired_secrets)",
        retiredSecretsKeptMs,
      )
      .one().at;
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(at, Date.now() + longestWakeMs));
  }

  /** Counts changes of secrets, so each change loads a new Worker with the new env. */
  private secretsVersion(): number {
    return this.ctx.storage.kv.get<number>("secrets:version") ?? 0;
  }

  /** Makes both slots pick up the new secrets: new Workers, and running instances stopped. */
  private secretsChanged(): void {
    const kv = this.ctx.storage.kv;
    kv.put("secrets:version", this.secretsVersion() + 1);
    // The Preview's problems start afresh, as it runs with the new Secrets (#104).
    // deferred: a request made with the old Secrets that logs after this counts as the new ones', as for a Build; tag lines with their Secrets' version if that misleads.
    const from = kv.get<PreviewLogsFrom>("preview:logs-from");
    if (from) kv.put<PreviewLogsFrom>("preview:logs-from", { ...from, afterLine: this.lastLogLine() });
    this.abortFacets("preview");
    this.abortFacets("deployment");
  }

  /** The id of the newest log line, or 0 before there's one. */
  private lastLogLine(): number {
    return this.sql().exec<{ id: number | null }>("SELECT MAX(id) AS id FROM logs").one().id ?? 0;
  }

  /** Stops the slot's running instances, so the next call starts them with the slot's new code or secrets. */
  private abortFacets(slot: Slot): void {
    for (const name of [...this.running].filter((running) => running.startsWith(`${slot}:`))) {
      this.ctx.facets.abort(name, new Error("The app has new code or secrets."));
      this.running.delete(name);
    }
  }



  private async receiveBrowserErrors(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const text = (await request.text()).slice(0, logLineLength * 2);
    let report: { kind?: unknown; message?: unknown };
    try {
      report = JSON.parse(text) as typeof report;
    } catch {
      return new Response(null, { status: 400 });
    }
    this.log("preview", "browser", [{ level: String(report.kind ?? "error"), message: String(report.message ?? "") }]);
    return new Response(null, { status: 204 });
  }

  /**
   * Passes only `__Host-` cookies from app code to the browser (ADR 0012),
   * and never the Preview's own. In the pane's frame they're made
   * partitioned, so an app's own sign-in works there too. Only the
   * platform's pages may frame the Preview, and HTML pages get the script
   * that reports front-end errors.
   */
  private fromApp(response: Response, slot: Slot, inFrame: boolean): Response {
    const headers = new Headers(response.headers);
    const cookies = headers.getSetCookie();
    if (cookies.length > 0) {
      headers.delete("Set-Cookie");
      for (const cookie of cookies) {
        const name = cookie.split("=", 1)[0]!.trim();
        if (name.startsWith("__Host-") && name !== sessionCookie) headers.append("Set-Cookie", inFrame ? partitioned(cookie) : cookie);
        else {
          const reason = name === sessionCookie ? "that name is the Preview's own" : "apps may only set cookies whose names start with __Host-";
          this.log(slot, "server", [{ level: "warn", message: `Dropped the cookie "${name}": ${reason}.` }]);
        }
      }
    }
    // A WebSocket's handshake keeps its socket, and the cookie rules above.
    if (response.webSocket) return new Response(null, { status: 101, webSocket: response.webSocket, headers });
    if (slot === "preview") headers.append("Content-Security-Policy", `frame-ancestors 'self' ${this.env.PLATFORM_ORIGIN}`);
    // Other apps on the apps domain are the same site, so their frames get the
    // Deployment's cookies. Unless the app says who may frame it, only its own pages may.
    else if (!/frame-ancestors/i.test(headers.get("Content-Security-Policy") ?? "") && !headers.has("X-Frame-Options")) {
      headers.append("Content-Security-Policy", "frame-ancestors 'self'");
    }
    const result = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    // The error reports are for the Developer, so only the Preview carries them.
    if (slot !== "preview" || !headers.get("Content-Type")?.includes("text/html")) return result;
    // Ahead of the page's own scripts: at the start of its <head> or <body>,
    // or before its first tag if it has neither.
    let injected = false;
    return new HTMLRewriter()
      .on("*", {
        element: (element) => {
          if (injected || element.tagName === "html") return;
          injected = true;
          if (element.tagName === "head" || element.tagName === "body") element.prepend(browserErrorScript, { html: true });
          else element.before(browserErrorScript, { html: true });
        },
      })
      .transform(result);
  }
}

/**
 * What an app's Durable Object bindings call (`app-data.ts`). Each instance
 * runs as a facet in the app's app host, in the slot the call came from (ADR 0015).
 */
export class AppData extends WorkerEntrypoint<Env, { label: string; slot: Slot }> {
  /** An instance's `setAlarm`, before it writes the alarm in its own storage (ADR 0021): the time to write. */
  setAlarm(binding: string, id: string, name: string | null, at: number): Promise<number> {
    const { label, slot } = this.ctx.props;
    return this.env.APP_HOSTS.getByName(label).keepAlarm(slot, binding, id, name, at);
  }

  /** An instance's `deleteAlarm`, before it deletes the alarm in its own storage (ADR 0021). */
  deleteAlarm(binding: string, id: string): Promise<void> {
    const { label, slot } = this.ctx.props;
    return this.env.APP_HOSTS.getByName(label).alarmDeleted(slot, binding, id);
  }

  callFacet(binding: string, id: string, name: string | null, method: string, args: unknown[]): Promise<unknown> {
    const { label, slot } = this.ctx.props;
    return this.env.APP_HOSTS.getByName(label).callFacet(slot, binding, id, name, method, args);
  }
}

/**
 * Receives an app's server logs from its Dynamic Worker's tail and keeps them
 * in its app host.
 */
export class AppTail extends WorkerEntrypoint<Env, { label: string; slot: Slot }> {
  override async tail(events: TraceItem[]): Promise<void> {
    const entries = events.flatMap((event) => [
      ...event.logs.map(({ level, message }) => ({ level, message: (message as unknown[]).map(asText).join(" ") })),
      ...event.exceptions.map(({ name, message }) => ({ level: "exception", message: `${name}: ${message}` })),
    ]);
    if (entries.length === 0) return;
    const { label, slot } = this.ctx.props;
    await this.env.APP_HOSTS.getByName(label).logFromTail(slot, entries);
  }
}

/** The Preview of `<label>-preview.<apps domain>`, otherwise the Deployment. */
export function slotOf(hostname: string): Slot {
  return hostname.split(".", 1)[0]!.endsWith("-preview") ? "preview" : "deployment";
}

/** The Preview's hostname for an app's label: `<label>-preview.<apps domain>`. */
export function previewHost(label: string, appsDomain: string): string {
  return `${label}-preview.${appsDomain}`;
}

/** The Deployment's hostname for an app's label: `<label>.<apps domain>`. */
export function deploymentHost(label: string, appsDomain: string): string {
  return `${label}.${appsDomain}`;
}

/**
 * Refuses a request another app on the apps domain sent. Those apps are the
 * same site, so the browser sends cookies with their requests: only the app's
 * own pages may change things. A browser that sends no `Sec-Fetch-Site` still
 * sends `Origin` with a change. A WebSocket's handshake is a GET, so it's held
 * to its Origin too.
 */
function refuseOtherApps(request: Request, url: URL): Response | null {
  const site = request.headers.get("Sec-Fetch-Site");
  const origin = request.headers.get("Origin");
  const crossOrigin = site ? site === "same-site" || site === "cross-site" : origin !== null && origin !== url.origin;
  const isUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if ((unsafeMethods.has(request.method) && crossOrigin) || (isUpgrade && origin !== url.origin)) {
    return new Response("Requests that change things must come from the app's own pages.", { status: 403 });
  }
  return null;
}

/** An app's label from its hostname, such as `notes-k3x9p2qa` from `notes-k3x9p2qa-preview.jigworks.app`. */
export function labelOf(hostname: string): string {
  return hostname.split(".", 1)[0]!.replace(/-preview$/, "");
}

/** Whether a label is one the platform could have given: a slug, then 8 letters and digits. */
export function isAppLabel(label: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{8}$/.test(label) && label.length <= 40;
}

/** A new app label for a Workspace: its name as a slug, then 8 random letters and digits. */
export function newAppLabel(workspaceName: string): string {
  const slug =
    workspaceName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20)
      .replace(/-+$/, "") || "app";
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const random = [...crypto.getRandomValues(new Uint8Array(8))].map((byte) => alphabet[byte % alphabet.length]).join("");
  return `${slug}-${random}`;
}

/**
 * The request as app code sees it: without Access's headers or cookie, and
 * with only `__Host-` cookies other than the Preview's own, so no other
 * site's cookies reach app code (ADR 0012).
 */
export function forApp(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) if (name.startsWith("cf-access-")) headers.delete(name);
  const cookies = (headers.get("Cookie") ?? "")
    .split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith("__Host-") && !cookie.startsWith(`${sessionCookie}=`));
  if (cookies.length > 0) headers.set("Cookie", cookies.join("; "));
  else headers.delete("Cookie");
  return new Request(request, { headers });
}

/**
 * The start of a response's body, up to `characters` or whatever arrived by
 * `deadline`, reading no further, so a long, endless or stalled body can't
 * hold up the Agent.
 */
async function readUpTo(response: Response, characters: number, deadline: number): Promise<{ body: string; truncated: boolean }> {
  if (!response.body) return { body: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  while (body.length <= characters) {
    const chunk = await beforeDeadline(reader.read(), deadline);
    if (!chunk) break;
    if (chunk.done) return { body: body + decoder.decode(), truncated: false };
    body += decoder.decode(chunk.value, { stream: true });
  }
  reader.cancel().catch(() => {});
  return { body: body.slice(0, characters), truncated: true };
}

/** What `promise` gives, or null if `deadline` comes first. */
export async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A path on the Preview to go to after signing in: never another site. */
function safePath(to: string): string {
  // Resolved as a browser would resolve the Location header, which ignores
  // tabs and newlines and reads a backslash as a slash.
  const base = "https://preview.invalid";
  const url = URL.parse(to, base);
  const path = url ? url.pathname + url.search + url.hash : "";
  // Checked once resolved too: `/a/..//elsewhere` resolves to `//elsewhere`, another site's address.
  return to.startsWith("/") && url?.origin === base && !path.startsWith("//") ? path : "/";
}

/** A cookie made to work in a cross-site frame: partitioned, and sent with cross-site requests. */
function partitioned(cookie: string): string {
  const attributes = cookie.split(";").filter((part) => !/^\s*(samesite|partitioned)\b/i.test(part));
  return [...attributes, " SameSite=None", " Partitioned"].join(";");
}

/** The Preview's session cookie a request carries, if any, unchecked. */
export function sessionCookieOf(request: Request): string | null {
  return cookieValue(request.headers.get("Cookie"), sessionCookie);
}

function cookieValue(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A ring from an instance's answer, or null if it didn't ring or the answer isn't one. */
function ringOf(rang: unknown): Ring | null {
  if (typeof rang !== "object" || rang === null) return null;
  const { outcome, retryCount, error } = rang as Record<string, unknown>;
  if (!ringOutcomes.includes(outcome as RingOutcome)) return null;
  if (!Number.isInteger(retryCount) || (retryCount as number) < 0 || (retryCount as number) > alarmRetries) return null;
  return { outcome: outcome as RingOutcome, retryCount: retryCount as number, error: typeof error === "string" ? error : null };
}

/** A wait in words, such as "2 seconds" or "32 minutes". */
function inWords(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const [count, unit] = seconds < 60 ? [seconds, "second"] : [Math.round(seconds / 60), "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** Text ending in a full stop, unless it already ends a sentence. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** An error as the logs show it. */
function described(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// Reports a page's uncaught errors, rejected promises and console.error calls
// to the app host, which keeps them in the Preview's logs.
const browserErrorScript = `<script>(() => {
  const send = (kind, message) => { try { navigator.sendBeacon(${JSON.stringify(browserErrorsPath)}, JSON.stringify({ kind, message: String(message).slice(0, ${logLineLength}) })); } catch {} };
  addEventListener("error", (event) => send("error", event.message + (event.filename ? " (" + event.filename + ":" + event.lineno + ":" + event.colno + ")" : "")));
  addEventListener("unhandledrejection", (event) => send("unhandledrejection", (event.reason && event.reason.stack) || event.reason));
  const original = console.error;
  console.error = (...args) => { send("console.error", args.map(String).join(" ")); original.apply(console, args); };
})();</script>`;
