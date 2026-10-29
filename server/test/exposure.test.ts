import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Plan step P2.2: the sidecar serves on the tailnet only unless MACROS_EXPOSURE is exactly "funnel".
const deploy = fileURLToPath(new URL("../../deploy", import.meta.url));
const config = (name: string) => JSON.parse(readFileSync(join(deploy, "tailscale", name), "utf8"));

describe("the Serve configs", () => {
  it.each([
    ["serve-tailnet.json", "http://server"],
    ["option-b-tailnet.json", "http://127.0.0.1"],
  ])("%s serves both listeners on the tailnet and has no AllowFunnel anywhere", (name, target) => {
    const text = readFileSync(join(deploy, "tailscale", name), "utf8");
    expect(text).not.toMatch(/funnel/i);
    expect(config(name)).toEqual({
      TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
      Web: {
        "${TS_CERT_DOMAIN}:443": { Handlers: { "/": { Proxy: `${target}:3001` } } },
        "${TS_CERT_DOMAIN}:8443": { Handlers: { "/": { Proxy: `${target}:3000` } } },
      },
    });
  });

  it.each([
    ["serve-funnel.json", "serve-tailnet.json"],
    ["option-b-funnel.json", "option-b-tailnet.json"],
  ])("%s differs from %s only by Funnel on 443", (funnel, tailnet) => {
    const { AllowFunnel, ...rest } = config(funnel);
    expect(AllowFunnel).toEqual({ "${TS_CERT_DOMAIN}:443": true });
    expect(rest).toEqual(config(tailnet));
  });
});

describe("check-exposure.sh", () => {
  const check = (value?: string) =>
    spawnSync("sh", [join(deploy, "tailscale/check-exposure.sh")], {
      env:
        value === undefined ? { PATH: process.env.PATH } : { PATH: process.env.PATH, MACROS_EXPOSURE: value },
      encoding: "utf8",
    }).status;

  it.each(["tailnet", "funnel"])("accepts %s", (value) => {
    expect(check(value)).toBe(0);
  });

  it.each([
    undefined,
    "",
    "Funnel",
    "funnel ",
    " funnel",
    "on",
    "public",
    "true",
    "../serve-funnel",
    "funnel\n",
  ])("refuses %j", (value) => {
    expect(check(value)).toBe(1);
  });
});

// The resolved stack, as Komodo would deploy it. Needs the docker CLI (compose config reads files only).
const hasDocker = spawnSync("docker", ["compose", "version"]).status === 0;

describe.skipIf(!hasDocker)("docker compose config", () => {
  const STACK_ENV = {
    POSTGRES_PASSWORD: "config-check",
    TZ: "Europe/Dublin",
    ALERT_WEBHOOK_URL: "https://hooks.example/config-check",
    PUBLIC_ORIGIN: "https://macros.example.ts.net",
    ADMIN_ORIGIN: "https://macros.example.ts.net:8443",
    RP_ID: "macros.example.ts.net",
    BETTER_AUTH_SECRET: "config-check-config-check-config-check",
    TS_AUTHKEY: "config-check",
  };

  function resolved(files: string[], exposure?: string) {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...STACK_ENV,
    };
    if (exposure !== undefined) env.MACROS_EXPOSURE = exposure;
    const result = spawnSync(
      "docker",
      [
        "compose",
        "--project-name",
        "macros",
        ...files.flatMap((file) => ["-f", join(deploy, file)]),
        "config",
        "--format",
        "json",
      ],
      { env, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as {
      services: Record<
        string,
        { environment?: Record<string, string>; depends_on?: Record<string, unknown> }
      >;
    };
  }

  it.each([
    ["option A", ["compose.yaml"], "serve"],
    ["option B", ["compose.yaml", "compose.option-b.yaml"], "option-b"],
  ])("%s serves tailnet-only by default and Funnel only for the exact value", (_label, files, prefix) => {
    for (const exposure of [undefined, "", "tailnet"]) {
      const stack = resolved(files, exposure);
      expect(stack.services.tailscale?.environment?.TS_SERVE_CONFIG, String(exposure)).toBe(
        `/config/${prefix}-tailnet.json`,
      );
      expect(stack.services["exposure-check"]?.environment?.MACROS_EXPOSURE).toBe("tailnet");
    }
    const funnel = resolved(files, "funnel");
    expect(funnel.services.tailscale?.environment?.TS_SERVE_CONFIG).toBe(`/config/${prefix}-funnel.json`);
    // The sidecar waits for the gate, which refuses any other value.
    expect(funnel.services.tailscale?.depends_on).toHaveProperty("exposure-check");
    expect(resolved(files, "Funnel").services["exposure-check"]?.environment?.MACROS_EXPOSURE).toBe("Funnel");
  });
});
