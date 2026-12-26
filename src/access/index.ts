import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface AccessConfig {
  /** The Access team domain, such as `example.cloudflareaccess.com`. */
  teamDomain: string | undefined;
  /** The Access application's AUD tag. */
  audience: string | undefined;
}

/** Who Access let through: a person by email, or a service token by its client ID. */
export type AccessIdentity = { kind: "person"; email: string } | { kind: "service-token"; clientId: string };

// jose's codes for a fault in the token. The rest, such as a timeout, are for
// failing to get Access's keys, which says nothing about the token.
const tokenFaults = /^ERR_(JWT|JWS)_|^ERR_JOSE_(ALG_NOT_ALLOWED|NOT_SUPPORTED)$|^ERR_JWKS_(NO|MULTIPLE)_MATCHING_KEY/;

const keySets = new Map<string, JWTVerifyGetKey>();

/**
 * Checks the Access token that Cloudflare Access adds to every request it lets
 * through. Returns the identity, or null when the request must be refused.
 * Without a team domain and an audience, every request is refused, so a
 * Worker deployed before its Access application exists stays closed. Throws
 * when Access's keys can't be read, so the request fails and nobody is told
 * they're signed out.
 */
export async function verifyAccess(
  request: Request,
  config: AccessConfig,
  keys: JWTVerifyGetKey | undefined = undefined,
): Promise<AccessIdentity | null> {
  const { teamDomain, audience } = config;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!teamDomain || !audience || !token) return null;
  const issuer = `https://${teamDomain}`;
  let keySet = keys ?? keySets.get(issuer);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    keySets.set(issuer, keySet);
  }
  try {
    const { payload } = await jwtVerify(token, keySet, { issuer, audience });
    if (typeof payload.email === "string" && payload.email) return { kind: "person", email: payload.email };
    if (typeof payload.common_name === "string" && payload.common_name) {
      return { kind: "service-token", clientId: payload.common_name };
    }
    return null;
  } catch (error) {
    if (error instanceof errors.JOSEError && tokenFaults.test(error.code)) return null;
    console.error(JSON.stringify({ event: "access-keys-failed", error: String(error) }));
    throw error;
  }
}
