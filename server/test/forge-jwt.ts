import { createPrivateKey, sign } from "node:crypto";
import { symmetricDecrypt } from "better-auth/crypto";
import { desc } from "drizzle-orm";
import type { Db } from "../src/db/client.ts";
import { jwks } from "../src/db/schema.ts";

// Signs an arbitrary payload with the server's current JWKS key, without the claims that the jwt
// plugin always stamps. Used to prove that the MCP gate itself requires them.
export async function signRaw(db: Db, secret: string, payload: Record<string, unknown>): Promise<string> {
  const [key] = await db.select().from(jwks).orderBy(desc(jwks.createdAt)).limit(1);
  if (!key) throw new Error("No JWKS key yet");
  const jwk = JSON.parse(await symmetricDecrypt({ key: secret, data: JSON.parse(key.privateKey) }));
  const alg = key.alg ?? "EdDSA";
  if (alg !== "EdDSA") throw new Error(`signRaw supports EdDSA only, got ${alg}`);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg, kid: key.id, typ: "JWT" })}.${encode(payload)}`;
  const signature = sign(null, Buffer.from(input), createPrivateKey({ key: jwk, format: "jwk" }));
  return `${input}.${signature.toString("base64url")}`;
}
