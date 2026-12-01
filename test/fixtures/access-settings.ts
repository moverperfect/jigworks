/** The Access settings the platform runs with in tests (see vitest.config.ts). */
export const testAccess = {
  teamDomain: "test.cloudflareaccess.com",
  audience: "test-platform-aud",
  /** The apps' own Access application (ADR 0012). */
  appsAudience: "test-apps-aud",
  developer: "developer@example.com",
  secondDeveloper: "second@example.com",
  /** Every email at exactly this domain is on the Developer list too. */
  developerDomain: "@team.example",
  /** A service token's client ID that acts as the Developer (SERVICE_TOKEN_DEVELOPERS). */
  serviceToken: "abc123.access",
  /** One that acts as someone who isn't on the Developer list. */
  strayServiceToken: "def456.access",
  /** One mapped to the Developer list's @domain entry, which isn't an email. */
  domainServiceToken: "ghi789.access",
  /** One mapped to `name@@<the @domain entry>`, which the domain entry would match. */
  doubleAtServiceToken: "mno345.access",
  /** One whose entry is `<client ID>=<email>=<more>`. */
  malformedServiceToken: "jkl012.access",
  origin: "https://app.jigworks.example",
  /** The apps domain (ADR 0012). */
  appsDomain: "jigworks-apps.example",
  /** An app's origin, on the apps domain. */
  appOrigin: "https://my-app-x1y2.jigworks-apps.example",
};
