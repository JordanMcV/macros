import { fileURLToPath } from "node:url";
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

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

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
      !url.hash &&
      (url.protocol === "https:" || LOCAL_HOSTS.has(url.hostname))
    );
  }, "must be an origin (scheme, host, optional port), and https unless the host is local")
  .transform((value) => new URL(value).origin);

export const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ }).refine((value) => {
  const url = tryUrl(value);
  return !!url && url.hostname !== "" && url.pathname.length > 1;
}, "must name a host and a database");

// IANA names only. Intl also accepts offsets such as "+01:00", which are not zones.
const timeZone = z.string().refine((value) => {
  if (!/^[A-Za-z]/.test(value)) return false;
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

// Unset or exactly empty sends sync alerts to the log only. Any other value must be an https URL
// once trimmed, so a blank or mistyped value fails closed instead of turning alerts off.
// The contact in the User-Agent of Open Food Facts requests, as OFF asks: an email address or an
// https URL the user chooses. Unset or empty disables the barcode lookup and the OFF sync.
export const offUserAgentContact = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined)
  .pipe(
    z
      .string()
      .max(200)
      .regex(/^[\x21-\x27\x2a-\x7e]+$/, "must be one printable token, without spaces or parentheses")
      .optional(),
  );

export const alertWebhookUrl = z
  .string()
  .optional()
  .transform((value) => (value === "" ? undefined : value?.trim()))
  .pipe(z.url({ protocol: /^https$/ }).optional());

const configSchema = z
  .object({
    DATABASE_URL: databaseUrl,
    PUBLIC_ORIGIN: origin,
    ADMIN_ORIGIN: origin,
    RP_ID: z.string().regex(/^[a-z0-9.-]+$/, "must be a lowercase host name"),
    BETTER_AUTH_SECRET: z.string().min(32),
    ALERT_WEBHOOK_URL: alertWebhookUrl,
    TZ: timeZone,
    // Required, with no default, so a missing value fails closed (SDD 8.4). Option A sets the
    // sidecar's fixed address; option B shares its namespace, so the peer is loopback.
    TRUSTED_PROXY_IP: ip,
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
    OFF_USER_AGENT_CONTACT: offUserAgentContact,
    // The admin API on the admin listener. Off unless "true"; the macros CLI does the same actions
    // from the host. Any value other than "true", "false", or empty stops the start.
    ADMIN_ENABLED: z
      .enum(["true", "false", ""])
      .optional()
      .transform((value) => value === "true"),
    // The built SPA. The image puts it at /app/web/dist, next to the server sources.
    WEB_DIST_DIR: z
      .string()
      .min(1)
      .default(fileURLToPath(new URL("../../web/dist", import.meta.url))),
  })
  .superRefine((config, ctx) => {
    // SDD 8.5: both listeners share one host, and the RP ID is exactly that host. A suffix match
    // would accept "ts.net" or "net" without a public suffix list.
    const publicHost = tryUrl(config.PUBLIC_ORIGIN)?.hostname;
    if (config.RP_ID !== publicHost) {
      ctx.addIssue({ code: "custom", path: ["RP_ID"], message: "must equal the host of PUBLIC_ORIGIN" });
    }
    if (tryUrl(config.ADMIN_ORIGIN)?.hostname !== publicHost) {
      ctx.addIssue({
        code: "custom",
        path: ["ADMIN_ORIGIN"],
        message: "must have the same host as PUBLIC_ORIGIN",
      });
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
