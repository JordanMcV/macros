import { loadConfig } from "./config.ts";

loadConfig();
// Listeners arrive in step 1.6. Fails loudly so a premature deploy is obvious.
console.error(
  JSON.stringify({ level: "error", message: "[Server] Listeners not implemented before plan step 1.6" }),
);
process.exit(1);
