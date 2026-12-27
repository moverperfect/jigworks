import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { exportJWK, generateKeyPair } from "jose";
import { defineConfig } from "vitest/config";
import { testAccess } from "./test/fixtures/access-settings.ts";
import { agentScripts } from "./test/fixtures/agent-scripts.ts";
import { fakeAnthropic } from "./test/fixtures/fake-anthropic.ts";
import { fakeRegistry } from "./test/fixtures/fake-registry.ts";
import { fakeResend } from "./test/fixtures/fake-resend.ts";
import { realPackage } from "./test/fixtures/real-package.mjs";
import { registryPackages } from "./test/fixtures/registry-data.ts";
import { templateVersions } from "./test/fixtures/template-packages.ts";

// The Templates' Hono is the real one, so their apps and the add-ons run as a
// Developer's would: just the parts the Templates and add-ons import, from the
// platform's own copy, published as the versions the Templates ask for.
const registry = fakeRegistry([
  realPackage("hono", [".", "./cookie", "./etag", "./html"], templateVersions("hono")),
  ...registryPackages,
]);
const anthropicKey = "test-anthropic-key";
const anthropic = fakeAnthropic(agentScripts, { apiKey: anthropicKey });

// The tests sign Access tokens with a key made for this run, so no private key
// is ever committed. Its public half is served where the platform fetches
// Access's signing keys, and its private half reaches the tests as a binding.
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const [publicJwk, privateJwk] = await Promise.all([exportJWK(publicKey), exportJWK(privateKey)]);

export default defineConfig({
  test: {
    // Each worker runs its own workerd, which compiles the large WebAssembly
    // modules and can reach about 2 GB. Uncapped, vitest starts one per core,
    // less one, which filled a shared machine's memory. Set at the root, not
    // in a project, so `--maxWorkers` can lower it and every project shares it.
    maxWorkers: 2,
    // The first Check and the first Build in an isolate compile large
    // WebAssembly modules, so each test is allowed two minutes.
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                ACCESS_TEAM_DOMAIN: testAccess.teamDomain,
                ACCESS_AUD: testAccess.audience,
                APPS_ACCESS_AUD: testAccess.appsAudience,
                DEVELOPER_LIST: `${testAccess.developer},${testAccess.secondDeveloper},${testAccess.developerDomain}`,
                SERVICE_TOKEN_DEVELOPERS: `${testAccess.serviceToken}=${testAccess.developer}, ${testAccess.strayServiceToken}=visitor@example.com, ${testAccess.domainServiceToken}=${testAccess.developerDomain}, ${testAccess.malformedServiceToken}=${testAccess.developer}=x, ${testAccess.doubleAtServiceToken}=name@${testAccess.developerDomain}`,
                PLATFORM_ORIGIN: testAccess.origin,
                APPS_DOMAIN: testAccess.appsDomain,
                // Tests never sign in, or reach a model, through a local .dev.vars.
                DEV_SIGNED_IN_AS: "",
                AGENT_BASE_URL: "",
                ANTHROPIC_API_KEY: anthropicKey,
                TEST_ACCESS_SIGNING_KEY: privateJwk,
                // Long enough for a Dynamic Worker's tail to reach the app host.
                PREVIEW_LOGS_WAIT_MS: 500,
                // Apps' alarms: short enough to wait for, and a cap a test can reach.
                APP_ALARM_MIN_INTERVAL_MS: 1_000,
                APP_ALARMS_PER_SLOT: 8,
                APP_ALARM_RING_DEADLINE_MS: 5_000,
              },
              // Outbound requests reach only the fake Access keys, the fake npm
              // registry, the scripted model and, for apps, the fake Resend.
              outboundService: async (request: Request) => {
                if (new URL(request.url).href === `https://${testAccess.teamDomain}/cdn-cgi/access/certs`) {
                  return Response.json({ keys: [publicJwk] });
                }
                return (
                  (await registry(request)) ??
                  (await anthropic(request)) ??
                  (await fakeResend(request)) ??
                  new Response("No outbound requests in tests", { status: 502 })
                );
              },
            },
          }),
        ],
        test: {
          name: "platform",
          include: ["test/**/*.test.ts"],
          testTimeout: 120_000,
          // Each test file that loads the platform loads its dependencies afresh.
          // Bundled once here, they're about 15 modules rather than 630, which
          // saves seconds a file. List the packages src/ and the tests import at
          // run time that have many modules, or that share code with one here:
          // left out, those would load a second copy of what they share.
          deps: {
            optimizer: {
              ssr: {
                enabled: true,
                include: ["@ai-sdk/anthropic", "@cloudflare/think", "ai", "hono", "jose", "semver", "zod"],
                // What workerd provides, with the Node modules they import by bare name.
                rolldownOptions: { external: [/^(cloudflare|node):/, "async_hooks", "crypto", "path"] },
              },
            },
          },
          // Vitest empties CSS files, even read with `?raw`; test/colours.test.ts reads the page's colours.
          css: { include: [/client\/src\/styles\.css/] },
        },
      },
    ],
  },
});
