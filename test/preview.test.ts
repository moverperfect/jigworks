import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { browserErrorsPath, sessionCookie, signInPath, type AppLogEntry } from "../src/apphost";
import type { BuildReport } from "../src/shared/build-report";
import { parseJsonc } from "../src/shared/jsonc";
import wranglerConfig from "../wrangler.jsonc?raw";
import { accessToken, testAccess } from "./helpers/access";
import { call, create, waitFor } from "./helpers/api";

// The Preview, through the platform Worker as a browser sees it. Each
// successful Build goes to the Workspace's app host, which runs it on a Dynamic Worker
// (ADR 0009) and signs its Developer in itself (ADR 0013).

const build = async (id: string) => {
  const response = await call(`/api/workspaces/${id}/build`, { method: "POST" });
  expect(response.status).toBe(200);
  return response.json<BuildReport>();
};

const save = async (id: string, path: string, text: string) => {
  const response = await call(`/api/workspaces/${id}/files/${path}`, { method: "PUT", text });
  expect(response.status).toBe(204);
};

const preview = async (id: string) => {
  const response = await call(`/api/workspaces/${id}/preview`);
  expect(response.status).toBe(200);
  return response.json<{ url: string; ready: boolean; hash: string | null }>();
};

const logs = async (id: string) => {
  const response = await call(`/api/workspaces/${id}/preview/logs`);
  expect(response.status).toBe(200);
  return (await response.json<{ logs: AppLogEntry[] }>()).logs;
};

/** A sign-in link for the Preview pane's frame, as the Workspace page asks for one. */
const signInLink = (id: string, to = "/", email?: string) =>
  call(`/api/workspaces/${id}/preview/sign-in`, { method: "POST", body: { to }, email });

/** The platform's page that signs a tab in to the Preview at `host`, once Access has let the Developer through. */
const tabSignIn = async (host: string, to = "/", email = testAccess.developer) =>
  exports.default.fetch(
    new Request(`${testAccess.origin}/preview-sign-in?host=${host}&to=${encodeURIComponent(to)}`, {
      headers: { "Cf-Access-Jwt-Assertion": await accessToken({ email }) },
      redirect: "manual",
    }),
  );

/** A request to an app's hostname, as a browser sends it. */
const browse = (url: string, { dest = "iframe", cookie, ...init }: RequestInit & { dest?: string; cookie?: string } = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Sec-Fetch-Dest", dest);
  if (cookie) headers.set("Cookie", cookie);
  return exports.default.fetch(new Request(url, { ...init, headers, redirect: "manual" }));
};

/** Signs in to a Workspace's Preview, in the pane's frame or a tab, and returns the session cookie. */
const signIn = async (id: string, destination: "iframe" | "document" = "iframe") => {
  const url =
    destination === "iframe"
      ? (await (await signInLink(id)).json<{ url: string }>()).url
      : (await tabSignIn(new URL((await preview(id)).url).hostname)).headers.get("Location")!;
  const response = await browse(url, { dest: destination });
  expect(response.status).toBe(303);
  return response.headers.getSetCookie()[0]!.split(";", 1)[0]!;
};

/** A request to the Preview with a pane session. */
const visit = async (id: string, path = "/", init: RequestInit & { dest?: string } = {}) => {
  const { url } = await preview(id);
  return browse(new URL(path, url).href, { dest: "empty", ...init, cookie: await signIn(id) });
};

describe("the Preview", () => {
  it("answers on the Workspace's own hostname once a Build succeeds", async () => {
    const workspace = await create("Preview Notes");
    const before = await preview(workspace.id);
    expect(before).toMatchObject({ ready: false, hash: null });
    expect(new URL(before.url).hostname).toMatch(new RegExp(`^preview-notes-[a-z0-9]{8}-preview\\.${testAccess.appsDomain.replaceAll(".", "\\.")}$`));
    expect((await visit(workspace.id)).status).toBe(503);

    const built = await build(workspace.id);
    expect(built).toMatchObject({ ok: true });
    // The page tells what's published from the hash of the Build the Preview runs.
    expect(await preview(workspace.id)).toMatchObject({ ready: true, hash: built.hash });
    const response = await visit(workspace.id);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Hello from your Worker");
  });

  it("runs with the Build's vars and compatibility flags", async () => {
    const workspace = await create("Preview Settings");
    await save(
      workspace.id,
      "wrangler.jsonc",
      JSON.stringify({
        main: "src/index.ts",
        compatibility_date: "2026-10-01",
        compatibility_flags: ["nodejs_compat", "no_global_navigator"],
        vars: { GREETING: "Hello" },
      }),
    );
    await save(
      workspace.id,
      "src/index.ts",
      `export default {
  fetch: (_request: Request, env: { GREETING: string }) => new Response(\`\${env.GREETING} \${typeof navigator}\`),
};
`,
    );
    await build(workspace.id);
    expect(await (await visit(workspace.id)).text()).toBe("Hello undefined");
  });

  it("keeps the last successful Build when a Build fails, and takes the next one", async () => {
    const workspace = await create("Preview Builds");
    await build(workspace.id);
    await save(workspace.id, "src/index.ts", "export default {");
    expect(await build(workspace.id)).toMatchObject({ ok: false });
    expect(await (await visit(workspace.id)).text()).toBe("Hello from your Worker");

    await save(workspace.id, "src/index.ts", 'export default { fetch: () => new Response("changed") };\n');
    expect(await build(workspace.id)).toMatchObject({ ok: true });
    expect(await (await visit(workspace.id)).text()).toBe("changed");
  });

  it("gives app code only its own __Host- cookies, and none of Access's headers", async () => {
    const workspace = await create("Preview Requests");
    await save(
      workspace.id,
      "src/index.ts",
      `export default {
  fetch: (request: Request) =>
    Response.json({ cookie: request.headers.get("cookie"), headers: [...request.headers.keys()] }),
};
`,
    );
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const session = await signIn(workspace.id);
    const response = await browse(url, {
      dest: "empty",
      cookie: `${session}; __Host-app=1; CF_Authorization=token; theme=dark`,
      headers: { "Cf-Access-Jwt-Assertion": "token", "Cf-Access-Authenticated-User-Email": testAccess.developer },
    });
    const seen = await response.json<{ cookie: string | null; headers: string[] }>();
    expect(seen.cookie).toBe("__Host-app=1");
    expect(seen.headers.filter((name) => name.startsWith("cf-access-"))).toEqual([]);
  });

  it("passes only __Host- cookies to the browser, partitioned in the pane, and logs a warning for any other", async () => {
    const workspace = await create("Preview Cookies");
    await save(
      workspace.id,
      "src/index.ts",
      `export default {
  fetch: () => {
    const headers = new Headers();
    headers.append("Set-Cookie", "__Host-app=1; Path=/; Secure; HttpOnly; SameSite=Lax");
    headers.append("Set-Cookie", "tracker=1; Domain=${testAccess.appsDomain}; Path=/");
    headers.append("Set-Cookie", "${sessionCookie}=stolen; Path=/; Secure");
    return new Response("ok", { headers });
  },
};
`,
    );
    await build(workspace.id);
    const inPane = await visit(workspace.id);
    expect(inPane.headers.getSetCookie()).toEqual(["__Host-app=1; Path=/; Secure; HttpOnly; SameSite=None; Partitioned"]);
    const { url } = await preview(workspace.id);
    const inTab = await browse(url, { dest: "empty", cookie: await signIn(workspace.id, "document") });
    expect(inTab.headers.getSetCookie()).toEqual(["__Host-app=1; Path=/; Secure; HttpOnly; SameSite=Lax"]);
    const entries = await logs(workspace.id);
    expect(entries).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining('"tracker"') }));
    expect(entries).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining(`"${sessionCookie}"`) }));
  });

  it("keeps the app's server logs and the front-end errors its pages report", async () => {
    const workspace = await create("Preview Logs");
    await save(
      workspace.id,
      "src/index.ts",
      `export default {
  fetch: () => {
    console.log("rendering the page");
    return new Response("<!doctype html><html><head><title>Hi</title></head><body>Hi</body></html>", {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
};
`,
    );
    await build(workspace.id);
    const page = await (await visit(workspace.id)).text();
    expect(page).toContain(browserErrorsPath);
    expect(page.indexOf(browserErrorsPath)).toBeLessThan(page.indexOf("<title>"));

    const report = await visit(workspace.id, browserErrorsPath, {
      method: "POST",
      body: JSON.stringify({ kind: "error", message: "boom is not defined (/app.js:3:7)" }),
    });
    expect(report.status).toBe(204);
    const entries = await waitFor(
      () => logs(workspace.id),
      (lines) => lines.some((line) => line.source === "server"),
    );
    expect(entries).toContainEqual(expect.objectContaining({ source: "server", level: "log", message: "rendering the page" }));
    expect(entries).toContainEqual(
      expect.objectContaining({ source: "browser", level: "error", message: "boom is not defined (/app.js:3:7)" }),
    );
  });

  it("reports front-end errors from pages without a <head> too", async () => {
    const workspace = await create("Preview Headless");
    await save(
      workspace.id,
      "src/index.ts",
      `export default {
  fetch: () => new Response("<h1>Hi</h1><script>boom()</script>", { headers: { "Content-Type": "text/html" } }),
};
`,
    );
    await build(workspace.id);
    const page = await (await visit(workspace.id)).text();
    expect(page).toContain(browserErrorsPath);
    expect(page.indexOf(browserErrorsPath)).toBeLessThan(page.indexOf("<h1>"));
  });

  it("passes WebSockets through, from the Preview's own pages only", async () => {
    const workspace = await create("Preview Sockets");
    await save(
      workspace.id,
      "src/index.ts",
      `export default {
  fetch: () => {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener("message", (event) => server.send(\`echo \${event.data}\`));
    return new Response(null, { status: 101, webSocket: client });
  },
};
`,
    );
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const cookie = await signIn(workspace.id, "document");
    const upgrade = (origin: string) => browse(url, { dest: "empty", cookie, headers: { Upgrade: "websocket", Origin: origin } });
    expect((await upgrade(`https://sibling-k3x9p2qa-preview.${testAccess.appsDomain}`)).status).toBe(403);

    const response = await upgrade(new URL(url).origin);
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    const reply = new Promise((resolve) => socket.addEventListener("message", (event) => resolve(event.data)));
    socket.send("hi");
    expect(await reply).toBe("echo hi");
    socket.close();
  });

  it("keeps /__jigworks/ for the platform, so app code never sees it", async () => {
    const workspace = await create("Preview Reserved");
    await save(workspace.id, "src/index.ts", 'export default { fetch: () => new Response("app") };\n');
    await build(workspace.id);
    expect(await (await visit(workspace.id, "/__jigworks")).text()).toBe("app");
    const reserved = await visit(workspace.id, "/__jigworks/anything");
    expect(reserved.status).toBe(404);
    expect(await reserved.text()).not.toBe("app");
  });

  it("shows a Workspace's Preview, logs and sign-in links only to its own Developer", async () => {
    const workspace = await create("Preview Private");
    const theirs = { email: testAccess.secondDeveloper };
    expect((await call(`/api/workspaces/${workspace.id}/preview`, theirs)).status).toBe(404);
    expect((await call(`/api/workspaces/${workspace.id}/preview/logs`, theirs)).status).toBe(404);
    expect((await signInLink(workspace.id, "/", testAccess.secondDeveloper)).status).toBe(404);
  });

  it("goes when its Workspace is deleted, sessions and all", async () => {
    const workspace = await create("Preview Deleted");
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const session = await signIn(workspace.id);
    const deleted = await call(`/api/workspaces/${workspace.id}`, { method: "DELETE", body: { confirmName: workspace.name } });
    expect(deleted.status).toBe(204);
    const after = await browse(url, { dest: "empty", cookie: session });
    expect(after.status).toBe(404);
    expect(await after.text()).not.toBe("Hello from your Worker");
  });

  it("comes with the first look for a Workspace whose successful Build predates its app host", async () => {
    const workspace = await create("Preview Older");
    await build(workspace.id);
    // As a Workspace built before ticket 08: no label, nothing sent to an app host.
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), (_instance, state) => {
      state.storage.kv.delete("app:label");
      state.storage.kv.delete("app:sent");
    });
    expect((await preview(workspace.id)).ready).toBe(true);
    expect(await (await visit(workspace.id)).text()).toBe("Hello from your Worker");
  });

  it("gives the Agent at most the start of a long or endless response", async () => {
    const workspace = await create("Preview Endless");
    await save(
      workspace.id,
      "src/index.ts",
      `export default {
  fetch: (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/long") return new Response("x".repeat(100_000));
    const chunk = new TextEncoder().encode("y".repeat(1_000));
    if (path === "/endless") return new Response(new ReadableStream({ pull: (controller) => controller.enqueue(chunk) }));
    const never = () => new Promise((resolve) => setTimeout(resolve, 120_000));
    if (path === "/stalled") {
      return new Response(new ReadableStream({ start: (controller) => controller.enqueue(chunk), pull: never }));
    }
    return never().then(() => new Response("too late"));
  },
};
`,
    );
    await build(workspace.id);
    const agent = env.WORKSPACES.getByName(workspace.id);
    const timers = vi.spyOn(globalThis, "setTimeout");
    let delays: number[] = [];
    const long = await agent.requestPreview({ method: "GET", path: "/long" }).finally(() => {
      delays = timers.mock.calls.map(([, ms]) => ms ?? 0);
      timers.mockRestore();
    });
    // The Agent gives a response 10 seconds. Other code sets timers meanwhile, such as the Agents SDK's 30 seconds for the Build after a save.
    expect(delays.filter((ms) => ms > 9_000 && ms <= 10_000)).not.toEqual([]);
    expect(long).toMatchObject({ status: 200, truncated: true });
    expect(long.body.length).toBe(20_000);
    const endless = await agent.requestPreview({ method: "GET", path: "/endless" });
    expect(endless).toMatchObject({ status: 200, truncated: true });
    // Three seconds each rather than the Agent's 10.
    const host = env.APP_HOSTS.getByName(await agent.appLabel());
    const [stalled, silent] = await Promise.all(["/stalled", "/silent"].map((path) => host.requestPreview({ method: "GET", path }, 3)));
    expect(stalled).toMatchObject({ status: 200, body: "y".repeat(1_000), truncated: true });
    expect(silent).toMatchObject({ status: 504, truncated: false });
  });

  it("gives the Agent every cookie an answer sets, and logs an app that can't start", async () => {
    const workspace = await create("Preview Cookies");
    const agent = env.WORKSPACES.getByName(workspace.id);
    const save = (text: string) => call(`/api/workspaces/${workspace.id}/files/src/index.ts`, { method: "PUT", text });
    await save('export default { fetch: () => new Response("hi", { headers: [["Set-Cookie", "__Host-a=1; Path=/; Secure"], ["Set-Cookie", "__Host-b=2; Path=/; Secure"]] }) };\n');
    await build(workspace.id);
    const { headers } = await agent.requestPreview({ method: "GET", path: "/" });
    expect(headers["set-cookie"]).toBe("__Host-a=1; Path=/; Secure\n__Host-b=2; Path=/; Secure");

    await save('throw new Error("no start");\nexport default { fetch: () => new Response("hi") };\n');
    await build(workspace.id);
    expect((await agent.requestPreview({ method: "GET", path: "/" })).status).toBe(500);
    await scheduler.wait(500);
    expect(await agent.previewLogs()).toEqual([expect.objectContaining({ level: "exception", message: expect.stringContaining("no start") })]);
  });

  it("lets the Agent send the Preview requests", async () => {
    const workspace = await create("Preview Tools");
    const before = await env.WORKSPACES.getByName(workspace.id).requestPreview({ method: "GET", path: "/" });
    expect(before.status).toBe(503);
    await build(workspace.id);
    const response = await env.WORKSPACES.getByName(workspace.id).requestPreview({ method: "GET", path: "api/hello/Agent" });
    expect(response).toMatchObject({ status: 200, body: JSON.stringify({ message: "Hello, Agent" }), truncated: false });
  });

  it("moves to a new label if another Workspace already holds the one it was given", async () => {
    const workspace = await create("Preview Labels");
    const given = await env.WORKSPACES.getByName(workspace.id).appLabel();
    const someoneElse = await env.APP_HOSTS.getByName(given).receiveBuild("another-workspace", given, {
      hash: "x",
      mainModule: "index.js",
      modules: { "index.js": 'export default { fetch: () => new Response("not yours") };' },
      compatibilityDate: "2026-10-01",
      compatibilityFlags: [],
      vars: {},
      assets: {},
      assetManifest: {},
      assetSettings: { notFoundHandling: "none", runWorkerFirst: false },
      durableObjects: {},
    });
    expect(someoneElse.accepted).toBe(true);

    await build(workspace.id);
    const label = await env.WORKSPACES.getByName(workspace.id).appLabel();
    expect(label).not.toBe(given);
    expect(label).toMatch(/^preview-labels-[a-z0-9]{8}$/);
    expect(await (await visit(workspace.id)).text()).toBe("Hello from your Worker");
  });
});

describe("a Preview with a front end", () => {
  it("serves the Build's assets before the Worker, with the Preview's own headers", async () => {
    const workspace = await create("Front End", undefined, "worker-react");
    expect(await build(workspace.id)).toMatchObject({ ok: true });
    const navigate = { headers: { "Sec-Fetch-Mode": "navigate" } };
    const page = await visit(workspace.id, "/", navigate);
    expect(page.headers.get("Content-Type")).toContain("text/html");
    expect(page.headers.get("Content-Security-Policy")).toBe(`frame-ancestors 'self' ${testAccess.origin}`);
    const html = await page.text();
    expect(html).toContain('href="/styles.css"');
    expect(html).toContain(browserErrorsPath);
    expect((await visit(workspace.id, "/styles.css")).headers.get("Content-Type")).toContain("text/css");

    // A page the front end routes itself; the Worker's API, even for a page navigation; and the Worker's own 404.
    expect(await (await visit(workspace.id, "/notes/42", navigate)).text()).toContain('href="/styles.css"');
    expect(await (await visit(workspace.id, "/api/hello/Tab", navigate)).json()).toEqual({ message: "Hello, Tab" });
    expect((await visit(workspace.id, "/missing.js")).status).toBe(404);
  });

  it("serves images and fonts in public/ byte for byte, in the Preview and the Deployment (#110)", async () => {
    const workspace = await create("Binary Assets", undefined, "worker-react");
    const stub = env.WORKSPACES.getByName(workspace.id);
    // Bytes that aren't UTF-8, written back as Think's bash writes them.
    const write = (path: string, bytes: Uint8Array) => runInDurableObject(stub, (instance) => instance.workspace.writeFileBytes(`/${path}`, bytes));
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80, 0xc3, 0xef, 0xbb, 0xbf]);
    const woff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0xd8, 0xff, 0xfe]);
    await write("public/logo.png", png);
    await write("public/fonts/body.woff2", woff2);
    const first = await build(workspace.id);
    expect(first).toMatchObject({ ok: true });

    const served = async (response: Response) => ({ type: response.headers.get("Content-Type"), bytes: new Uint8Array(await response.arrayBuffer()) });
    const expected = [
      { type: "image/png", bytes: png },
      { type: "font/woff2", bytes: woff2 },
    ];
    // Twice, so the second response isn't left with a body the first used up.
    for (let time = 0; time < 2; time++) {
      expect([await served(await visit(workspace.id, "/logo.png")), await served(await visit(workspace.id, "/fonts/body.woff2"))]).toEqual(expected);
    }

    const published = await call(`/api/workspaces/${workspace.id}/deployment`, { method: "POST", body: { replaces: null } });
    expect(published.status).toBe(200);
    const { url } = await published.json<{ url: string }>();
    const open = async (path: string) =>
      exports.default.fetch(
        new Request(new URL(path, url), {
          headers: { "Cf-Access-Jwt-Assertion": await accessToken({ email: "colleague@example.com" }, { audience: testAccess.appsAudience }) },
        }),
      );
    expect([await served(await open("/logo.png")), await served(await open("/fonts/body.woff2"))]).toEqual(expected);

    // Bytes that would read as the same text make a new Build.
    await write("public/logo.png", png.with(9, 0xfe));
    const second = await build(workspace.id);
    expect(second).toMatchObject({ ok: true, cached: false });
    expect(second.hash).not.toBe(first.hash);
    expect((await served(await visit(workspace.id, "/logo.png"))).bytes).toEqual(png.with(9, 0xfe));
  });
});

describe("signing in to the Preview", () => {
  it("lets the pane in with a link that works once, then only with the session it gives", async () => {
    const workspace = await create("Sign In Pane");
    await build(workspace.id);
    const { url } = await (await signInLink(workspace.id, "/api/hello/Pane")).json<{ url: string }>();
    expect(new URL(url).pathname).toBe(signInPath);

    const exchanged = await browse(url, { dest: "iframe" });
    expect(exchanged.status).toBe(303);
    expect(exchanged.headers.get("Location")).toBe("/api/hello/Pane");
    const [cookie] = exchanged.headers.getSetCookie();
    expect(cookie).toMatch(new RegExp(`^${sessionCookie}=[A-Za-z0-9_-]+; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=\\d+$`));

    expect((await browse(url, { dest: "iframe" })).status).toBe(403);
    const page = await browse(new URL("/api/hello/Pane", url).href, { dest: "iframe", cookie: cookie!.split(";", 1)[0] });
    expect(await page.json()).toEqual({ message: "Hello, Pane" });
    expect(page.headers.get("Content-Security-Policy")).toBe(`frame-ancestors 'self' ${testAccess.origin}`);
  });

  it("refuses a link opened the wrong way, or on another app's hostname", async () => {
    const workspace = await create("Sign In Wrong");
    const other = await create("Sign In Other");
    const { url } = await (await signInLink(workspace.id)).json<{ url: string }>();
    expect((await browse(url, { dest: "document" })).status).toBe(403);

    const { url: second } = await (await signInLink(workspace.id)).json<{ url: string }>();
    const { url: otherPreview } = await preview(other.id);
    await signInLink(other.id);
    const elsewhere = new URL(second);
    elsewhere.hostname = new URL(otherPreview).hostname;
    expect((await browse(elsewhere.href, { dest: "iframe" })).status).toBe(403);
  });

  it("never treats an Access token as a session on a Preview hostname", async () => {
    const workspace = await create("Sign In Access");
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const token = await accessToken({ email: testAccess.developer });
    const response = await browse(url, { dest: "empty", headers: { "Cf-Access-Jwt-Assertion": token }, cookie: `CF_Authorization=${token}` });
    expect(response.status).toBe(401);
  });

  it("asks the pane for a new link when its frame has no session", async () => {
    const workspace = await create("Sign In Expired");
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const response = await browse(url, { dest: "iframe", cookie: `${sessionCookie}=made-up` });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain(`parent.postMessage({ type: "jigworks:preview-signed-out" }, ${JSON.stringify(testAccess.origin)})`);
  });

  it("sends a tab without a session through the platform, which signs its Developer back in", async () => {
    const workspace = await create("Sign In Tab");
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const away = await browse(new URL("/api/hello/Tab?x=1", url).href, { dest: "document" });
    expect(away.status).toBe(303);
    const back = new URL(away.headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(`${testAccess.origin}/preview-sign-in`);

    // The platform is behind Access; a cross-site navigation is fine here.
    const token = await accessToken({ email: testAccess.developer });
    const fromPlatform = await exports.default.fetch(
      new Request(back, { headers: { "Cf-Access-Jwt-Assertion": token, "Sec-Fetch-Site": "cross-site" }, redirect: "manual" }),
    );
    expect(fromPlatform.status).toBe(303);
    const link = fromPlatform.headers.get("Location")!;
    const exchanged = await browse(link, { dest: "document" });
    expect(exchanged.headers.get("Location")).toBe("/api/hello/Tab?x=1");
    expect(exchanged.headers.getSetCookie()[0]).toContain("SameSite=Lax");
    expect(exchanged.headers.getSetCookie()[0]).not.toContain("Partitioned");
  });

  it("won't sign anyone into someone else's Preview, or send them to another site", async () => {
    const workspace = await create("Sign In Theirs");
    await build(workspace.id);
    const host = new URL((await preview(workspace.id)).url).hostname;
    expect((await tabSignIn(host, "/", testAccess.secondDeveloper)).status).toBe(404);

    for (const elsewhere of ["//elsewhere.example/steal", "/\\elsewhere.example/steal", "/\t/elsewhere.example/steal", "/a/..//elsewhere.example/steal", "https://elsewhere.example/", "//[oops"]) {
      const link = (await tabSignIn(host, elsewhere)).headers.get("Location")!;
      const exchanged = await browse(link, { dest: "document" });
      expect(exchanged.headers.get("Location")).toBe("/");
    }
  });

  it("refuses changes sent from other apps on the apps domain", async () => {
    const workspace = await create("Sign In Siblings");
    await build(workspace.id);
    const response = await visit(workspace.id, "/", { method: "POST", headers: { "Sec-Fetch-Site": "same-site" } });
    expect(response.status).toBe(403);
    // A browser that sends no Sec-Fetch-Site still sends Origin.
    const sibling = `https://sibling-k3x9p2qa.${testAccess.appsDomain}`;
    expect((await visit(workspace.id, "/", { method: "POST", headers: { Origin: sibling } })).status).toBe(403);
  });
});

describe("limiting requests to the Preview (#113)", () => {
  // Access lets Preview hostnames through (ADR 0013), so the platform Worker caps how fast one client may knock.
  const limits = (parseJsonc(wranglerConfig) as { ratelimits: { name: string; simple: { limit: number; period: number } }[] }).ratelimits;
  const simple = (name: string) => limits.find((binding) => binding.name === name)!.simple;
  const { limit, period } = simple("PREVIEW_RATE_LIMIT");
  // Requests with a session cookie, real or made up, count against a looser limit of their own.
  const withSession = simple("PREVIEW_SESSION_RATE_LIMIT");
  const from = (ip: string) => ({ "CF-Connecting-IP": ip });
  /**
   * Miniflare's rate-limit windows follow the clock, and a burst that runs
   * into the next one starts a fresh count. So `burst` runs again, as another
   * client, if it didn't fit in one window of `period` seconds, and returns
   * what the one that fitted did.
   */
  const inOneWindow = async <T>(period: number, burst: (client: number) => Promise<T>): Promise<T> => {
    for (let client = 1; client <= 3; client++) {
      const window = Math.floor(Date.now() / (period * 1000));
      const answer = await burst(client);
      if (Math.floor(Date.now() / (period * 1000)) === window) return answer;
    }
    throw new Error(`The burst took longer than ${period} seconds three times.`);
  };

  it("answers a burst from one client past the limit with 429, and only that client on that Preview", async () => {
    const workspace = await create("Limit Burst");
    const other = await create("Limit Other");
    const { url } = await preview(workspace.id);
    const elsewhere = (await preview(other.id)).url;
    const { over, neighbour, onAnother } = await inOneWindow(period, async (client) => {
      const as = (ip: string) => ({ dest: "empty", headers: from(ip) });
      const address = `203.0.113.${client}`;
      for (let i = 0; i < limit; i++) expect((await browse(url, as(address))).status).not.toBe(429);
      return {
        over: await browse(url, as(address)),
        neighbour: await browse(url, as(`198.51.100.${client}`)),
        onAnother: await browse(elsewhere, as(address)),
      };
    });
    expect(over.status).toBe(429);
    expect(over.headers.get("Retry-After")).toBe(String(period));
    expect(neighbour.status).not.toBe(429);
    expect(onAnother.status).not.toBe(429);
  });

  it("counts an IPv6 client by its /64, the block one subscriber is given", async () => {
    const workspace = await create("Limit Six");
    const { url } = await preview(workspace.id);
    const { sameBlock, nextBlock } = await inOneWindow(period, async (client) => {
      const block = `2001:db8:${client.toString(16)}`;
      for (let i = 0; i < limit; i++) await browse(url, { dest: "empty", headers: from(`${block}:1::${i.toString(16)}`) });
      return {
        sameBlock: await browse(url, { dest: "empty", headers: from(`${block}:1:ffff::1`) }),
        nextBlock: await browse(url, { dest: "empty", headers: from(`${block}:2::1`) }),
      };
    });
    expect(sameBlock.status).toBe(429);
    expect(nextBlock.status).not.toBe(429);
  });

  it("answers a flood with a made-up session cookie with 429 past the looser limit", async () => {
    const workspace = await create("Limit Made Up");
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const over = await inOneWindow(withSession.period, async (client) => {
      const madeUp = { dest: "empty", cookie: `${sessionCookie}=made-up`, headers: from(`203.0.113.${client}`) };
      for (let i = 0; i < withSession.limit; i++) expect((await browse(url, madeUp)).status).toBe(401);
      return browse(url, madeUp);
    });
    expect(over.status).toBe(429);
    expect(over.headers.get("Retry-After")).toBe(String(withSession.period));

    // The Developer, signed in from another address, is untouched.
    const cookie = await signIn(workspace.id);
    expect((await browse(new URL("/api/hello/Pane", url).href, { dest: "empty", cookie, headers: from("198.51.100.1") })).status).toBe(200);
  });

  it("leaves a busy minute of signed-in use well clear of the looser limit", () => {
    // A page polling every 5 s, as the live-updates add-on's can, and 20 page loads of a page with 5 assets.
    const busyMinute = 60 / 5 + 20 * 6;
    expect(busyMinute * 4).toBeLessThanOrEqual(withSession.limit);
  });

  it("doesn't count the Developer's signed-in requests against the strict limit, nor the Agent's at all", async () => {
    const workspace = await create("Limit Developer");
    await build(workspace.id);
    const { url } = await preview(workspace.id);
    const cookie = await signIn(workspace.id);
    for (let i = 0; i <= limit; i++) await browse(url, { dest: "empty", headers: from("203.0.113.9") });
    // A page that polls, as the live-updates add-on's do, keeps going past the limit.
    for (let i = 0; i <= limit; i++) {
      expect((await browse(new URL("/api/hello/Poll", url).href, { dest: "empty", cookie, headers: from("203.0.113.9") })).status).toBe(200);
    }
    // The Agent's request_preview reaches the app host without passing the Worker's fetch.
    for (let i = 0; i <= limit; i++) await browse(url, { dest: "empty" });
    expect((await env.WORKSPACES.getByName(workspace.id).requestPreview({ method: "GET", path: "/" })).status).toBe(200);
  });
});

describe("Builds after a save", () => {
  it("follow the Developer's saves on the server, so the Preview does too", async () => {
    const workspace = await create("Preview Saves");
    await save(workspace.id, "src/index.ts", 'export default { fetch: () => new Response("one") };\n');
    await save(workspace.id, "src/index.ts", 'export default { fetch: () => new Response("two") };\n');
    // Nothing asks for a Build: the save alone leads to one.
    const report = await waitFor(
      async () => (await call(`/api/workspaces/${workspace.id}/build`)).json<BuildReport | null>(),
      (latest) => latest !== null,
    );
    expect(report).toMatchObject({ ok: true });
    // On a slow machine the first save may be built before the second arrives, and the second after it.
    expect(await waitFor(async () => (await visit(workspace.id)).text(), (text) => text === "two")).toBe("two");
  });
});
