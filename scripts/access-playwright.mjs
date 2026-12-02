/**
 * Lets a Playwright browser context through Cloudflare Access with the live
 * checks' service token (docs/development.md, Live checks):
 *
 *   import { passAccess } from "./scripts/access-playwright.mjs";
 *   await passAccess(context, (host) => host === "app.jigworks.dev" || host.endsWith(".jigworks.app"));
 *
 * The token goes only to the hosts `isAccessHost` accepts. Playwright's
 * `extraHTTPHeaders` would send it to every host a page reaches, an app's
 * CDNs and APIs included. Each request is fetched without following
 * redirects, so a redirect goes back to the browser, which asks again through
 * this route: a Deployment that redirects elsewhere never gets the token sent
 * on.
 *
 * Playwright's routes don't see WebSockets: a page's WebSocket gets past
 * Access with the cookie Access sets on the token's first request (see
 * docs/development.md, Live checks). `DEBUG=pw:api` logs the headers. A
 * response is passed on only once it has all arrived, so a stream that never
 * ends fails after route.fetch's timeout.
 *
 * @param {import("playwright").BrowserContext} context
 * @param {(hostname: string) => boolean} isAccessHost
 */
export async function passAccess(context, isAccessHost) {
  const id = process.env.CF_ACCESS_CLIENT_ID;
  const secret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (!id || !secret) {
    throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be set: see docs/development.md, Live checks.");
  }
  await context.route(
    (url) => url.protocol === "https:" && isAccessHost(url.hostname),
    async (route) => {
      const headers = { ...route.request().headers(), "cf-access-client-id": id, "cf-access-client-secret": secret };
      let response;
      try {
        response = await route.fetch({ headers, maxRedirects: 0 });
      } catch {
        // Playwright's error lists the request's headers, the secret among
        // them, so it's dropped: the page sees a failed request instead.
        await route.abort("failed");
        return;
      }
      await route.fulfill({ response });
    },
  );
}
