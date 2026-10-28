import { AsyncLocalStorage } from "node:async_hooks";

// Per Better Auth request: when it started, and the epoch captured when a sign-in began (epoch.ts).
interface AuthRequest {
  startedAt: number;
  signInUserId?: string;
  signInEpoch?: number;
}

const store = new AsyncLocalStorage<AuthRequest>();

export const withAuthRequest = <T>(run: () => T) => store.run({ startedAt: Date.now() }, run);
export const currentAuthRequest = () => store.getStore();
