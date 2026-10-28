import { createHmac, timingSafeEqual } from "node:crypto";

export type LinkKind = "bootstrap" | "invite" | "device" | "recovery" | "step-up";

// SDD 9.1: a short-lived context token signed by the server. It names the action, the target user,
// and the link id. Single use comes from consuming the link, not from the token.
export interface ContextToken {
  act: LinkKind;
  sub: string;
  lnk: string;
  chl?: string;
  exp: number;
}

const key = (secret: string) => createHmac("sha256", secret).update("macros/context-token/v1").digest();
const mac = (secret: string, payload: string) => createHmac("sha256", key(secret)).update(payload).digest();

export function signContextToken(secret: string, token: ContextToken): string {
  const payload = Buffer.from(JSON.stringify(token)).toString("base64url");
  return `${payload}.${mac(secret, payload).toString("base64url")}`;
}

export function verifyContextToken(secret: string, value: unknown, now = Date.now()): ContextToken | null {
  if (typeof value !== "string") return null;
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = mac(secret, payload);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const token = JSON.parse(Buffer.from(payload, "base64url").toString()) as ContextToken;
    if (typeof token.exp !== "number" || token.exp <= now) return null;
    if (typeof token.sub !== "string" || typeof token.lnk !== "string" || typeof token.act !== "string")
      return null;
    return token;
  } catch {
    return null;
  }
}
