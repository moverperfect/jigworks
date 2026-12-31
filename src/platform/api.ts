import { zipSync } from "fflate";
import { Hono, type Context } from "hono";
import type { WorkspaceRecord } from "../shared/workspace";
import { isHidden, isPackagePath, maxFileBytes, normalisePath } from "../files";
import { newAppName, validateWorkspaceName } from "../shared/workspace-name";
import { getTemplate } from "../templates";

/** `record` is the Workspace the path names, set for the routes under it. */
export type Platform = { Bindings: Env; Variables: { email: string; record: WorkspaceRecord } };

/** The JSON API behind the platform's pages, at /api. The request gate has already let the request in. */
export const api = new Hono<Platform>();

const developer = (c: Context<Platform>) => c.env.DEVELOPERS.getByName(c.get("email"));
const workspace = (c: Context<Platform>) => c.env.WORKSPACES.getByName(c.get("record").id);
const noSuchWorkspace = (c: Context<Platform>) => c.json({ error: "There's no such Workspace." }, 404);
// Well inside the 2 MB a message can take where it's stored, at up to 3 bytes a character.
const maxMessageLength = 200_000;
const messageTooLong = (c: Context<Platform>) =>
  c.json({ error: `Your message is too long. Keep it to ${maxMessageLength.toLocaleString("en-GB")} characters.` }, 413);

api.get("/me", (c) => c.json({ email: c.get("email") }));

api.get("/workspaces", async (c) => c.json({ workspaces: await developer(c).list() }));

/**
 * Creates a Workspace from the Developer's `{ message }`: an empty one named
 * "New app", whose first Turn starts with the message and starts the app
 * (ADR 0018). Or, for tests and scripts, from `{ name, template }`.
 */
api.post("/workspaces", async (c) => {
  const body = await c.req.json<{ message?: unknown; name?: unknown; template?: unknown }>().catch(() => null);
  let name = newAppName;
  let template: string | null = null;
  let message: string | null = null;
  if (body?.message !== undefined) {
    message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) return c.json({ error: "Say what you'd like to make." }, 400);
    if (message.length > maxMessageLength) return messageTooLong(c);
  } else {
    name = typeof body?.name === "string" ? body.name : "";
    const invalid = validateWorkspaceName(name);
    if (invalid) return c.json({ error: invalid }, 400);
    template = typeof body?.template === "string" ? (getTemplate(body.template)?.id ?? null) : null;
    if (!template) return c.json({ error: "There's no Template with that name." }, 400);
  }
  // Listed before it's filled, so a Workspace left half-made by a failure can
  // still be seen and deleted.
  const record = await developer(c).add({ id: crypto.randomUUID(), name: name.trim(), template, createdAt: new Date().toISOString() });
  const created = c.env.WORKSPACES.getByName(record.id);
  await created.initialise(c.get("email"), record.template ? { template: record.template, name: record.name } : undefined);
  if (message !== null) {
    const turn = await created.startTurn(message, c.get("email"));
    if (!turn.ok) throw new Error(turn.error);
  }
  return c.json({ workspace: record }, 201);
});

// Every route under a Workspace is only for the Developer whose list it's on.
api.use("/workspaces/:id/*", async (c, next) => {
  const record = await developer(c).get(c.req.param("id"));
  if (!record) return noSuchWorkspace(c);
  c.set("record", record);
  await next();
});

api.get("/workspaces/:id", (c) => c.json({ workspace: c.get("record") }));

/**
 * Renames the app. The name is only the list's: the app's label, and so its
 * address, stays as it was. Refused until the Agent has started the app,
 * whose name would replace the Developer's.
 */
api.patch("/workspaces/:id", async (c) => {
  const record = c.get("record");
  if (record.template === null) return c.json({ error: "Your app hasn't started yet. Wait for the Agent to start it." }, 409);
  const body = await c.req.json<{ name?: unknown }>().catch(() => null);
  const name = typeof body?.name === "string" ? body.name : "";
  const invalid = validateWorkspaceName(name);
  if (invalid) return c.json({ error: invalid }, 400);
  // Read back, as a Turn or a save may have changed the record since.
  const renamed = await developer(c).rename(record.id, name.trim());
  return renamed ? c.json({ workspace: renamed }) : noSuchWorkspace(c);
});

api.delete("/workspaces/:id", async (c) => {
  const record = c.get("record");
  const body = await c.req.json<{ confirmName?: unknown }>().catch(() => null);
  if (body?.confirmName !== record.name) {
    return c.json({ error: "Type the Workspace's name exactly to delete it." }, 400);
  }
  // The data goes before the record, so if removing the record fails, deleting
  // again completes the deletion.
  try {
    await workspace(c).removeApp();
    // The Agents SDK's destroy() drops every table, then resets the object,
    // which can cut off its reply.
    await workspace(c).destroy();
  } catch (error) {
    if (!String(error).includes("destroyed")) throw error;
  }
  await developer(c).remove(record.id);
  return c.body(null, 204);
});

api.get("/workspaces/:id/export", async (c) => {
  const zip = zipSync(await workspace(c).exportFiles());
  return new Response(zip, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": contentDisposition(`${c.get("record").name}.zip`),
    },
  });
});

api.get("/workspaces/:id/packages", async (c) => c.json(await workspace(c).packageStatus()));

api.post("/workspaces/:id/packages", async (c) => {
  const body = await c.req.json<{ name?: unknown; range?: unknown; dev?: unknown }>().catch(() => null);
  if (typeof body?.name !== "string") return c.json({ error: "Say which Package to add." }, 400);
  const result = await workspace(c).addPackage(body.name, {
    range: typeof body.range === "string" ? body.range : undefined,
    dev: typeof body.dev === "boolean" ? body.dev : undefined,
  });
  if (!result.ok) return c.json({ error: result.error }, result.busy ? 409 : 400);
  return c.json({ package: { name: body.name, version: result.version }, ...result.status });
});

api.get("/workspaces/:id/files", async (c) => c.json({ files: await workspace(c).listFiles() }));

api.get("/workspaces/:id/files/:path{.+}", async (c) => {
  let path: string;
  try {
    path = normalisePath(c.req.param("path"));
  } catch {
    path = "";
  }
  // A path that can't be in the Workspace, or is kept for the Conversation, is a file it doesn't have.
  const file = path && !isHidden(path) ? await workspace(c).readFile(path) : null;
  if (!file) return c.json({ error: "There's no such file in the Workspace." }, 404);
  if ("binary" in file) return c.json({ error: "This file isn't text, so the editor can't open it." }, 415);
  return c.text(file.text, 200, { "content-type": "text/plain; charset=utf-8" });
});

api.post("/workspaces/:id/check", async (c) => {
  const record = c.get("record");
  // The Workspace logs each Check, but can't time one: its clock doesn't move
  // during a Check. This times the call from here, where the call is I/O
  // (stage 2 in docs/findings.md).
  const started = Date.now();
  const log = { workspace: record.id, template: record.template };
  try {
    const report = await workspace(c).check();
    console.log(JSON.stringify({ event: "check-request", ...log, durationMs: Date.now() - started }));
    return c.json(report);
  } catch (error) {
    console.log(JSON.stringify({ event: "check-failed", ...log, durationMs: Date.now() - started, error: String(error) }));
    throw error;
  }
});

api.post("/workspaces/:id/build", async (c) => {
  // As for a Check: the Workspace logs each Build, and its clock can't time
  // one, so this times the call from here. `{ again: true }` builds an app that was too big a moment ago.
  const body = await c.req.json<{ again?: unknown }>().catch(() => null);
  const started = Date.now();
  const report = await workspace(c).build("developer", { again: body?.again === true });
  const durationMs = Date.now() - started;
  const log = { event: "build-request", workspace: c.get("record").id, by: "developer", durationMs, ok: report.ok, cached: report.cached };
  console.log(JSON.stringify(log));
  return c.json(report);
});

api.get("/workspaces/:id/build", async (c) => c.json(await workspace(c).latestBuild()));

// Runs every test file (ADR 0017). As for a Check, the Workspace logs each
// run, and this times it.
api.post("/workspaces/:id/tests", async (c) => {
  const started = Date.now();
  const report = await workspace(c).runTests();
  const log = { event: "test-request", workspace: c.get("record").id, files: report.files.length, durationMs: Date.now() - started };
  console.log(JSON.stringify(log));
  return c.json(report);
});

api.get("/workspaces/:id/tests", async (c) => c.json(await workspace(c).latestTests()));

api.get("/workspaces/:id/preview", async (c) => c.json(await workspace(c).preview()));

api.get("/workspaces/:id/deployment", async (c) => c.json(await workspace(c).deployment()));

// Publishes in place of the Deployment whose Build is `replaces`, or none: the one the page shows.
api.post("/workspaces/:id/deployment", async (c) => {
  const body = await c.req.json<{ replaces?: unknown }>().catch(() => null);
  const replaces = typeof body?.replaces === "string" ? body.replaces : null;
  const result = await workspace(c).publish(replaces);
  return result.ok ? c.json(result.deployment) : c.json({ error: result.error }, 409);
});

// Secrets (ADR 0016): names in, names out. A value is never sent back.
api.get("/workspaces/:id/secrets", async (c) => c.json({ secrets: await workspace(c).secretNames() }));

api.put("/workspaces/:id/secrets/:name", async (c) => {
  const body = await c.req.json<{ value?: unknown }>().catch(() => null);
  const result = await workspace(c).setSecret(c.req.param("name"), body?.value);
  return result.ok ? c.body(null, 204) : c.json({ error: result.error }, 400);
});

api.delete("/workspaces/:id/secrets/:name", async (c) => {
  await workspace(c).removeSecret(c.req.param("name"));
  return c.body(null, 204);
});

// A sign-in link for the Preview pane's frame. A tab signs in through `/preview-sign-in`.
api.post("/workspaces/:id/preview/sign-in", async (c) => {
  const body = await c.req.json<{ to?: unknown }>().catch(() => null);
  const to = typeof body?.to === "string" ? body.to : "/";
  return c.json({ url: await workspace(c).previewSignIn("iframe", to) });
});

api.get("/workspaces/:id/preview/logs", async (c) => c.json({ logs: await workspace(c).previewLogs() }));

// What the page says beside the app about its Preview's problems (#104).
api.get("/workspaces/:id/preview/problems", async (c) => c.json(await workspace(c).latestPreviewProblems()));

api.get("/workspaces/:id/check", async (c) => c.json(await workspace(c).latestCheck()));

api.put("/workspaces/:id/files/:path{.+}", async (c) => {
  let path: string;
  try {
    path = normalisePath(c.req.param("path"));
  } catch {
    return c.json({ error: "That isn't a path inside the Workspace." }, 400);
  }
  if (isHidden(path)) return c.json({ error: "That path is kept for the Conversation." }, 400);
  if (isPackagePath(path)) return c.json({ error: "Packages aren't Workspace files, so nothing can be written under /node_modules." }, 400);
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > maxFileBytes) {
    return c.json({ error: `A Workspace file can't be larger than ${maxFileBytes / 1_000_000} MB.` }, 413);
  }
  const result = await workspace(c).writeFile(path, text);
  return result.ok ? c.body(null, 204) : c.json({ error: result.error }, 409);
});

// The Conversation: the Agents SDK's own WebSocket protocol, straight to the
// Workspace's Durable Object. Its sockets follow every Turn as it runs.
api.get("/workspaces/:id/conversation", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "Connect with a WebSocket." }, 426);
  return workspace(c).fetch(c.req.raw);
});

// Starts a Turn with the Developer's `{ message }`, or, once they've added a
// Secret the Agent asked for, with the platform's note of its name: `{ secret }`.
api.post("/workspaces/:id/turns", async (c) => {
  const body = await c.req.json<{ message?: unknown; secret?: unknown }>().catch(() => null);
  const stub = workspace(c);
  let result;
  if (body?.secret !== undefined) {
    const secret = typeof body.secret === "string" ? body.secret : "";
    if (!(await stub.secretNames()).some(({ name }) => name === secret)) return c.json({ error: "There's no secret with that name. Save it first." }, 400);
    result = await stub.startTurn({ addedSecret: secret }, c.get("email"));
  } else {
    const message = typeof body?.message === "string" ? body.message.trim() : "";
    if (!message) return c.json({ error: "Write a message for the Agent." }, 400);
    if (message.length > maxMessageLength) return messageTooLong(c);
    result = await stub.startTurn(message, c.get("email"));
  }
  return result.ok ? c.body(null, 202) : c.json({ error: result.error }, 409);
});

api.post("/workspaces/:id/conversation/start-fresh", async (c) => {
  const result = await workspace(c).startFresh();
  return result.ok ? c.body(null, 204) : c.json({ error: result.error }, 409);
});

api.all("*", (c) => c.json({ error: "Not found." }, 404));

/** A Content-Disposition header for a download, whatever characters the Workspace's name has. */
function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^A-Za-z0-9 ._-]/g, "-");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
