import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { verifyAccess } from "../src/access";

const config = { teamDomain: "example.cloudflareaccess.com", audience: "example-aud" };
let keys: ReturnType<typeof createLocalJWKSet>;
let sign: (payload: JWTPayload, issuer?: string, expires?: string | number) => Promise<string>;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  sign = (payload, issuer = `https://${config.teamDomain}`, expires = "5m") =>
    new SignJWT(payload)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(issuer)
      .setAudience(config.audience)
      .setIssuedAt()
      .setExpirationTime(expires)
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

  it("refuses a token that has expired, is for another application, or is no token", async () => {
    const good = await sign({ email: "developer@example.com" });
    expect(await verifyAccess(requestWith(good), { ...config, audience: "another" }, keys)).toBeNull();
    const elsewhere = await generateKeyPair("RS256");
    const forged = await new SignJWT({ email: "developer@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setExpirationTime("5m").sign(elsewhere.privateKey);
    const unknownKey = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "k2" }).sign(elsewhere.privateKey);
    const expired = await sign({ email: "developer@example.com" }, undefined, 1);
    for (const token of [forged, unknownKey, expired, "no token", "a.b.c", ""]) expect(await verifyAccess(requestWith(token), config, keys)).toBeNull();
  });

  it("fails, rather than refuse the person, when Access's keys can't be read", async () => {
    const token = await sign({ email: "developer@example.com" });
    for (const error of [new TypeError("Network connection lost."), new errors.JWKSTimeout(), new errors.JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response")]) {
      await expect(verifyAccess(requestWith(token), config, () => Promise.reject(error))).rejects.toBe(error);
    }
  });

  it("refuses everything while the team domain or audience is unset", async () => {
    const anyTeam = await sign({ email: "developer@example.com" }, "https://");
    expect(await verifyAccess(requestWith(anyTeam), { ...config, teamDomain: "" }, keys)).toBeNull();
    // Without an audience to check, jose takes a token for any application.
    const anyApp = await sign({ email: "developer@example.com" });
    expect(await verifyAccess(requestWith(anyApp), { ...config, audience: undefined }, keys)).toBeNull();
  });
});
