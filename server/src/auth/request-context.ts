import { AsyncLocalStorage } from "node:async_hooks";

// Per Better Auth request: when it started, the epoch captured when a sign-in began (epoch.ts), and
// the code of the grant a code exchange created (grants.ts).
interface AuthRequest {
  startedAt: number;
  signInUserId?: string;
  signInEpoch?: number;
  grantCodeId?: string;
}

const store = new AsyncLocalStorage<AuthRequest>();

export const withAuthRequest = <T>(run: () => T) => store.run({ startedAt: Date.now() }, run);
export const currentAuthRequest = () => store.getStore();
