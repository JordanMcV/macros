import { randomUUID } from "node:crypto";

// Seeds the diary suite's world, the way the server's integration fixtures do: a member whose
// passkey private key the spec loads into its virtual authenticator (CDP WebAuthn.addCredential),
// and a few synced foods to search. identity.spec.ts registers its own user from the seeded invite.

const serverDir = new URL("../../server/", import.meta.url);
const sharedIndex = new URL("../../shared/src/index.ts", import.meta.url);

export interface DiarySeed {
  userName: string;
  credential: { credentialId: string; privateKey: string; userHandle: string; rpId: string };
}

// biome-ignore lint/suspicious/noExplicitAny: the server's Db type lives in another package.
export async function seedDiary(db: any): Promise<DiarySeed> {
  const schema = await import(new URL("src/db/schema.ts", serverDir).href);
  const { SoftAuthenticator } = await import(new URL("test/authenticator.ts", serverDir).href);
  const { normaliseSearchText } = await import(sharedIndex.href);

  const userId = randomUUID();
  const userName = "Dana";
  await db
    .insert(schema.user)
    .values({ id: userId, name: userName, email: `${userId}@users.macros.invalid` });
  await db
    .insert(schema.userProfiles)
    .values({ userId, displayName: userName, timeZone: "Europe/Dublin", role: "member" });
  const authenticator = new SoftAuthenticator("localhost", "http://localhost");
  await db.insert(schema.passkey).values({
    id: randomUUID(),
    userId,
    credentialID: authenticator.credentialId.toString("base64url"),
    publicKey: authenticator.cosePublicKey().toString("base64"),
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
    transports: "internal",
    createdAt: new Date(),
  });

  const synced = (name: string, brand: string | null, extra: Record<string, unknown>) => ({
    kind: "synced" as const,
    source: "off" as const,
    sourceId: randomUUID(),
    sourceRevision: "e2e-1",
    normaliserVersion: 1,
    name,
    brand,
    inScope: true,
    visibility: "public" as const,
    searchText: normaliseSearchText([name, brand ?? ""].join(" ")),
    ...extra,
  });
  const [bread] = await db
    .insert(schema.foods)
    .values(
      synced("Wholemeal Bread", "Brennans", {
        basis: "mass",
        energyKcal: 240,
        proteinG: 11,
        carbohydrateG: 40,
        fatG: 3,
      }),
    )
    .returning();
  await db
    .insert(schema.foodServings)
    .values({ foodId: bread.id, label: "1 slice", amount: 1, unit: "item", grams: 40 });
  await db.insert(schema.foods).values(
    synced("Porridge Oats", "Flahavan's", {
      basis: "mass",
      energyKcal: 375,
      proteinG: 13,
      carbohydrateG: 60,
      fatG: 8,
    }),
  );

  // The authenticator's key is a private field; the virtual authenticator needs it as PKCS#8.
  const keys = (authenticator as unknown as { keys: { privateKey: import("node:crypto").KeyObject } }).keys;
  return {
    userName,
    credential: {
      credentialId: authenticator.credentialId.toString("base64"),
      privateKey: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      userHandle: Buffer.from(userId).toString("base64"),
      rpId: "localhost",
    },
  };
}
