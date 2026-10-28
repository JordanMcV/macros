import { z } from "zod";
import { normalizeIp } from "./net/ip.ts";

// Exact CIMD client_id URLs. Sources: spike/VERSIONS.md on branch spike/m0, "CIMD client ids".
export const DEFAULT_CIMD_CLIENT_IDS = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://claude.ai/oauth/claude-code-client-metadata",
  "https://chatgpt.com/oauth/client.json",
];

export const PUBLIC_PORT = 3001;
export const ADMIN_PORT = 3000;

// Zod runs refinements even after a format check fails, so parse defensively.
const tryUrl = (value: string) => (URL.canParse(value) ? new URL(value) : null);

// Origins feed the passkey origin list, the OAuth issuer, and the token audience.
const origin = z
  .url({ protocol: /^https?$/ })
  .refine((value) => {
    const url = tryUrl(value);
    return (
      !!url &&
      url.hostname !== "" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    );
  }, "must be an origin: scheme, host, and optional port only")
  .transform((value) => new URL(value).origin);

export const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ }).refine((value) => {
  const url = tryUrl(value);
  return !!url && url.hostname !== "" && url.pathname.length > 1;
}, "must name a host and a database");

const timeZone = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, "must be an IANA time zone");

const ip = z.string().transform((value, ctx) => {
  const normalized = normalizeIp(value);
  if (!normalized) ctx.addIssue({ code: "custom", message: "must be an IP address" });
  return normalized ?? value;
});

const configSchema = z
  .object({
    DATABASE_URL: databaseUrl,
    PUBLIC_ORIGIN: origin,
    ADMIN_ORIGIN: origin,
    RP_ID: z.string().regex(/^[a-z0-9.-]+$/, "must be a lowercase host name"),
    BETTER_AUTH_SECRET: z.string().min(32),
    ALERT_WEBHOOK_URL: z.url({ protocol: /^https$/ }),
    TZ: timeZone,
    // Option A sets the sidecar's fixed address. Option B shares its namespace, so the peer is loopback.
    TRUSTED_PROXY_IP: ip.default("127.0.0.1"),
    CIMD_CLIENT_IDS: z
      .string()
      .optional()
      .transform((value) =>
        value
          ? value
              .split(",")
              .map((id) => id.trim())
              .filter(Boolean)
          : DEFAULT_CIMD_CLIENT_IDS,
      )
      .pipe(z.array(z.url({ protocol: /^https$/ })).min(1)),
    MCP_LEGACY: z.enum(["reject", "stateless"]).default("reject"),
  })
  .superRefine((config, ctx) => {
    // WebAuthn: the RP ID must be each origin's host or a registrable suffix of it.
    for (const key of ["PUBLIC_ORIGIN", "ADMIN_ORIGIN"] as const) {
      const host = tryUrl(config[key])?.hostname ?? "";
      if (host !== config.RP_ID && !host.endsWith(`.${config.RP_ID}`)) {
        ctx.addIssue({
          code: "custom",
          path: ["RP_ID"],
          message: `must be the host of ${key} or a suffix of it`,
        });
      }
    }
  });

export type Config = z.infer<typeof configSchema>;

export function parseConfig(env: NodeJS.ProcessEnv) {
  return configSchema.safeParse(env);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = parseConfig(env);
  if (!result.success) {
    console.error(
      JSON.stringify({
        level: "error",
        message: "[Config] Invalid environment",
        issues: z.prettifyError(result.error),
      }),
    );
    process.exit(1);
  }
  return result.data;
}
