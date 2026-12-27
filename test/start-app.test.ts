import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { WorkspaceRecord } from "../src/shared/workspace";
import { maxRetries } from "../src/shared/conversation";
import { testAccess } from "./helpers/access";
import { call, create, createFromMessage } from "./helpers/api";
import { connect, firstTurnEnd, history, runTurn, toolResults, turnEnd } from "./helpers/conversation";

// A new app starts from the Developer's message, and the Agent starts it
// with start_app (ADR 0018). The model is the scripted one in
// test/fixtures/agent-scripts.ts.

const startAppFirst = "The app hasn't started yet, so this tool can't run. Start it first with start_app.";

const listed = async (id: string) => {
  const { workspaces } = await (await call("/api/workspaces")).json<{ workspaces: WorkspaceRecord[] }>();
  return workspaces.find((workspace) => workspace.id === id);
};
const files = async (id: string) => (await call(`/api/workspaces/${id}/files`)).json<{ files: string[] }>();
const latest = async (id: string, report: "check" | "build") => (await call(`/api/workspaces/${id}/${report}`)).json();

describe("creating a Workspace from a message", () => {
  it("lists an empty Workspace named New app, and starts its first Turn with the message", async () => {
    const workspace = await createFromMessage("[script:slow] A sign-up sheet for my running club");
    expect(workspace).toMatchObject({ name: "New app", template: null });
    expect(await listed(workspace.id)).toEqual(workspace);
    expect(await files(workspace.id)).toEqual({ files: [] });

    const conversation = await connect(workspace.id);
    const first = await conversation.next((frame) => frame.type === "cf_agent_state");
    expect(first.state?.turn).not.toBeNull();
    const ended = await turnEnd(conversation, 0);
    const [message] = await history(workspace.id);
    expect(message).toMatchObject({ role: "user", parts: [{ type: "text", text: "[script:slow] A sign-up sheet for my running club" }] });

    // A Turn that didn't start the app has nothing to check, build or test.
    expect(ended).toMatchObject({ status: "completed", startedApp: false, noApp: true, checkErrors: null, buildErrors: null, testFailures: null });
    expect(await latest(workspace.id, "check")).toBeNull();
    expect(await latest(workspace.id, "build")).toBeNull();
  });

  it("lists a Workspace that couldn't be set up, which can still start its app or be deleted", async () => {
    const { id } = await env.DEVELOPERS.getByName(testAccess.developer).add({ id: crypto.randomUUID(), name: "New app", template: null, createdAt: new Date().toISOString() });
    expect((await call(`/api/workspaces/${id}/turns`, { method: "POST", body: { message: "[script:start-app] A sign-up sheet" } })).status).toBe(202);
    expect(await firstTurnEnd(id)).toMatchObject({ startedApp: true });
    expect(await listed(id)).toMatchObject({ name: "Sunday Runs", template: "worker" });
    expect((await call(`/api/workspaces/${id}`, { method: "DELETE", body: { confirmName: "Sunday Runs" } })).status).toBe(204);
    expect(await listed(id)).toBeUndefined();
  });

  it("refuses a message with nothing in it", async () => {
    const response = await call("/api/workspaces", { method: "POST", body: { message: "  " } });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Say what you'd like to make." });
  });

  it("refuses the Developer's files, Packages and Secrets until the app has started", async () => {
    // say-hello never starts the app.
    const workspace = await createFromMessage("[script:say-hello] Hi");
    // While its Turn runs, they're refused for that instead.
    const conversation = await connect(workspace.id);
    await conversation.next((frame) => frame.type === "cf_agent_state" && frame.state?.turn === null);
    const notStarted = { error: "Your app hasn't started yet. Wait for the Agent to start it." };
    const changes = [
      call(`/api/workspaces/${workspace.id}/files/src/index.ts`, { method: "PUT", text: "export {};\n" }),
      call(`/api/workspaces/${workspace.id}/packages`, { method: "POST", body: { name: "@fake/a" } }),
      call(`/api/workspaces/${workspace.id}/secrets/API_KEY`, { method: "PUT", body: { value: "x" } }),
    ];
    for (const response of await Promise.all(changes)) {
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await response.json()).toEqual(notStarted);
    }
    expect(await files(workspace.id)).toEqual({ files: [] });
  });
});

describe("start_app", () => {
  it("starts the app from the Template the Agent chose, names it, and makes its address from the name", async () => {
    const workspace = await createFromMessage("[script:start-app] A sign-up sheet for my running club");
    const ended = await firstTurnEnd(workspace.id);
    expect(ended).toMatchObject({ status: "completed", startedApp: true, noApp: false, checkErrors: 0, buildErrors: 0, retries: 0 });

    // The Turn's end counts as a change.
    expect(await listed(workspace.id)).toEqual({ ...workspace, name: "Sunday Runs", template: "worker", changedAt: expect.any(String) });
    expect((await files(workspace.id)).files).toEqual(expect.arrayContaining(["AGENTS.md", "package.json", "src/index.ts"]));
    const preview = await (await call(`/api/workspaces/${workspace.id}/preview`)).json();
    expect(preview).toMatchObject({ url: expect.stringMatching(/^https:\/\/sunday-runs-[a-z0-9]{8}-preview\./), ready: true });

    // The Turn's instructions predate the app's AGENTS.md, so start_app gives it.
    const [started] = await toolResults(workspace.id);
    expect(started).toEqual({ tool: "start_app", result: expect.stringContaining("Started Sunday Runs from the worker Template.") });
    expect(started!.result).toContain("<agents-md>\n# This Workspace");
  });

  it("refuses the other file tools until the app has started", async () => {
    const workspace = await createFromMessage("[script:write-before-start] A sign-up sheet");
    const ended = await firstTurnEnd(workspace.id);
    expect(ended).toMatchObject({ startedApp: true, checkErrors: 0 });
    expect(await toolResults(workspace.id)).toEqual([
      { tool: "write", result: startAppFirst },
      { tool: "start_app", result: expect.stringContaining("Started Sunday Runs") },
    ]);
    expect((await files(workspace.id)).files).not.toContain("src/count.ts");
  });

  it("refuses every tool that changes, checks, builds or tests files before then", async () => {
    const workspace = await createFromMessage("[script:use-tools-before-start] Anything");
    await firstTurnEnd(workspace.id);
    const results = await toolResults(workspace.id);
    expect(results.map(({ tool }) => tool)).toEqual(["write", "edit", "delete", "bash", "add_package", "add_addon", "check", "build", "test"]);
    expect(results.map(({ result }) => result)).toEqual(Array(9).fill(startAppFirst));
    expect(await files(workspace.id)).toEqual({ files: [] });
    // Refused tools are counted as finished, so a later check or build doesn't wait for them.
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), (instance) => {
      expect((instance as unknown as { toolsRunning: number }).toolsRunning).toBe(0);
    });
  });

  it("refuses ask_for_secret until then, since the Developer couldn't add the Secret, so the Turn carries on", async () => {
    const workspace = await createFromMessage("[script:ask-for-secret-before-start] Email me when someone signs up");
    expect(await firstTurnEnd(workspace.id)).toMatchObject({ status: "completed", asked: null, noApp: true });
    expect(await toolResults(workspace.id)).toEqual([
      { tool: "ask_for_secret", result: "The app hasn't started yet, so the Developer can't add a secret. Start it first with start_app." },
    ]);
  });

  it("can start the app again after the Turn that started it is undone", async () => {
    const workspace = await createFromMessage("[script:start-and-break] A sign-up sheet for my running club");
    const ended = await firstTurnEnd(workspace.id);
    // The Turn left the app broken, so it's undone: the Workspace is empty again, with nothing to check or build.
    expect(ended).toMatchObject({ checkErrors: 1, retries: maxRetries, restored: true, startedApp: false, noApp: true, testFailures: null });
    expect(await files(workspace.id)).toEqual({ files: [] });
    expect(await latest(workspace.id, "check")).toBeNull();
    expect(await latest(workspace.id, "build")).toBeNull();
    // The Template's Build that went to the Preview went with it, and the list names it as before.
    expect(await (await call(`/api/workspaces/${workspace.id}/preview`)).json()).toMatchObject({ ready: false });
    expect(await listed(workspace.id)).toMatchObject({ name: "New app", template: null });

    const again = await runTurn(workspace.id, await connect(workspace.id), "Try again");
    expect(again).toMatchObject({ startedApp: true, noApp: false, checkErrors: 0, buildErrors: 0, restored: false });
    expect(await listed(workspace.id)).toMatchObject({ name: "Second go", template: "worker" });
    const preview = await (await call(`/api/workspaces/${workspace.id}/preview`)).json();
    expect(preview).toMatchObject({ url: expect.stringMatching(/^https:\/\/second-go-[a-z0-9]{8}-preview\./), ready: true });
  });

  it("is refused in a Workspace that has files", async () => {
    const workspace = await create("Already started");
    const ended = await runTurn(workspace.id, await connect(workspace.id), "[script:start-app] Start again");
    expect(ended).toMatchObject({ startedApp: false, noApp: false });
    expect(await toolResults(workspace.id)).toEqual([
      { tool: "start_app", result: "Couldn't start the app. The app has already started." },
    ]);
    expect(await listed(workspace.id)).toEqual({ ...workspace, changedAt: expect.any(String) });
  });

  it("is refused once the app has started, even after the Agent deletes every file", async () => {
    const workspace = await create("Emptied");
    const before = await files(workspace.id);
    const ended = await runTurn(workspace.id, await connect(workspace.id), "[script:empty-then-start] Start over");
    expect(await toolResults(workspace.id)).toEqual([
      { tool: "bash", result: expect.anything() },
      { tool: "start_app", result: "Couldn't start the app. The app has already started." },
    ]);
    // The app is still started, so the Turn ended with its Check and Build, and their retries,
    // and was undone, since an app with no files doesn't build.
    expect(ended).toMatchObject({ startedApp: false, noApp: false, retries: maxRetries, restored: true });
    expect(ended.buildErrors).toBeGreaterThan(0);
    expect(await files(workspace.id)).toEqual(before);
    expect(await listed(workspace.id)).toEqual({ ...workspace, changedAt: expect.any(String) });
  });
});
