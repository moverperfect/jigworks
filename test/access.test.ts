import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { verifyAccess } from "../src/access";

const config = { teamDomain: "example.cloudflareaccess.com", audience: "example-aud" };
let keys: ReturnType<typeof createLocalJWKSet>;
let sign: (payload: JWTPayload, issuer?: string) => Promise<string>;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  sign = (payload, issuer = `https://${config.teamDomain}`) =>
    new SignJWT(payload)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(issuer)
      .setAudience(config.audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
});

const requestWith = (token: string) => new Request("https://app.jigworks.example/", { headers: { "Cf-Access-Jwt-Assertion": token } });

describe("verifyAccess", () => {
  it("lets a signed-in person through", async () => {
    const token = await sign({ email: "developer@example.com" });
    expect(await verifyAccess(requestWith(token), config, keys)).toEqual({ kind: "person", email: "developer@example.com" });
  });

  it("refuses a token from another team", async () => {
    const token = await sign({ email: "developer@example.com" }, "https://elsewhere.cloudflareaccess.com");
    expect(await verifyAccess(requestWith(token), config, keys)).toBeNull();
  });

  it("refuses everything while the team domain or audience is unset", async () => {
    const anyTeam = await sign({ email: "developer@example.com" }, "https://");
    expect(await verifyAccess(requestWith(anyTeam), { ...config, teamDomain: "" }, keys)).toBeNull();
    // Without an audience to check, jose takes a token for any application.
    const anyApp = await sign({ email: "developer@example.com" });
    expect(await verifyAccess(requestWith(anyApp), { ...config, audience: undefined }, keys)).toBeNull();
  });
});
