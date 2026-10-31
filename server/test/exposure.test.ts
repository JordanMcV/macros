import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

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

// The sidecar's entrypoint, run with sh and, when Docker is up, inside the pinned sidecar image.
// MACROS_CONTAINERBOOT=env makes the final exec print the environment containerboot would get.
const hasDocker = spawnSync("docker", ["compose", "version"]).status === 0;
const SIDECAR_IMAGE = "tailscale/tailscale:v1.104.4";
const emptyDir = mkdtempSync(join(tmpdir(), "macros-serve-empty-"));
afterAll(() => rmSync(emptyDir, { recursive: true, force: true }));

type Run = (args: string[], env: Record<string, string>) => { status: number | null; stdout: string };
const runners: [string, Run | undefined][] = [
  [
    "sh",
    (args, env) =>
      spawnSync("sh", [join(deploy, "tailscale/start-sidecar.sh"), ...args], {
        env: { PATH: process.env.PATH ?? "", MACROS_SERVE_CONFIG_DIR: join(deploy, "tailscale"), ...env },
        encoding: "utf8",
      }),
  ],
  [
    SIDECAR_IMAGE,
    hasDocker
      ? (args, env) =>
          spawnSync(
            "docker",
            [
              "run",
              "--rm",
              "--network",
              "none",
              "-v",
              `${join(deploy, "tailscale")}:/config:ro`,
              "-v",
              `${emptyDir}:/empty:ro`,
              ...Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
              "--entrypoint",
              "sh",
              SIDECAR_IMAGE,
              "/config/start-sidecar.sh",
              ...args,
            ],
            { encoding: "utf8" },
          )
      : undefined,
  ],
];

describe.each(runners)("start-sidecar.sh with %s", (_label, run) => {
  const runIf = it.skipIf(!run);
  const start = (prefix: string, exposure?: string, extra: Record<string, string> = {}) =>
    (run as Run)([prefix], {
      MACROS_CONTAINERBOOT: "env",
      ...(exposure === undefined ? {} : { MACROS_EXPOSURE: exposure }),
      ...extra,
    });
  const exported = (stdout: string) => stdout.match(/^TS_SERVE_CONFIG=(.*)$/m)?.[1];
  const dir = (label: string) => (label === "sh" ? join(deploy, "tailscale") : "/config");

  runIf.each([
    ["serve", undefined, "serve-tailnet.json"],
    ["serve", "", "serve-tailnet.json"],
    ["serve", "tailnet", "serve-tailnet.json"],
    ["serve", "funnel", "serve-funnel.json"],
    ["option-b", undefined, "option-b-tailnet.json"],
    ["option-b", "tailnet", "option-b-tailnet.json"],
    ["option-b", "funnel", "option-b-funnel.json"],
  ])("%s with MACROS_EXPOSURE=%j exports %s and runs containerboot", (prefix, exposure, file) => {
    const result = start(prefix, exposure);
    expect(result.status, result.stdout).toBe(0);
    expect(exported(result.stdout)).toBe(`${dir(_label)}/${file}`);
  });

  runIf.each([
    "Funnel",
    "FUNNEL",
    "funnel ",
    " funnel",
    "on",
    "public",
    "true",
    "../serve-funnel",
    "funnel\n",
    "tailnet;funnel",
  ])("refuses MACROS_EXPOSURE=%j before containerboot", (exposure) => {
    const result = start("serve", exposure);
    expect(result.status).toBe(1);
    expect(exported(result.stdout)).toBeUndefined();
  });

  runIf.each(["", "option-a", "../serve", "serve-funnel"])("refuses the layout %j", (prefix) => {
    const result = start(prefix, "tailnet");
    expect(result.status).toBe(1);
    expect(exported(result.stdout)).toBeUndefined();
  });

  runIf("refuses a missing config file before containerboot", () => {
    const result = start("serve", "tailnet", {
      MACROS_SERVE_CONFIG_DIR: _label === "sh" ? emptyDir : "/empty",
    });
    expect(result.status).toBe(1);
    expect(exported(result.stdout)).toBeUndefined();
  });

  runIf("stops after the checks with --check", () => {
    const result = (run as Run)(["serve", "--check"], {
      MACROS_CONTAINERBOOT: "env",
      MACROS_EXPOSURE: "funnel",
    });
    expect(result.status).toBe(0);
    expect(exported(result.stdout)).toBeUndefined();
    expect((run as Run)(["serve", "--check"], { MACROS_EXPOSURE: "Funnel" }).status).toBe(1);
  });
});

// The resolved stack, as Komodo would deploy it. compose config reads the files only.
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
  type Service = {
    entrypoint?: string[];
    environment?: Record<string, string>;
    depends_on?: Record<string, { condition?: string }>;
  };

  function resolved(files: string[], exposure?: string, without: string[] = [], extra = {}) {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...STACK_ENV,
      ...extra,
    };
    if (exposure !== undefined) env.MACROS_EXPOSURE = exposure;
    for (const key of without) delete env[key];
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
    return JSON.parse(result.stdout) as { services: Record<string, Service> };
  }

  it.each([
    ["option A", ["compose.yaml"], "serve"],
    ["option B", ["compose.yaml", "compose.option-b.yaml"], "option-b"],
  ])("%s starts the sidecar through the wrapper, behind the deploy-time check", (_label, files, prefix) => {
    for (const exposure of [undefined, "", "tailnet", "funnel", "Funnel"]) {
      const { services } = resolved(files, exposure);
      const sidecar = services.tailscale;
      expect(sidecar?.entrypoint).toEqual(["sh", "/config/start-sidecar.sh", prefix]);
      // The wrapper owns TS_SERVE_CONFIG; compose must not set it.
      expect(sidecar?.environment).not.toHaveProperty("TS_SERVE_CONFIG");
      expect(sidecar?.environment?.MACROS_EXPOSURE).toBe(exposure || "tailnet");
      expect(sidecar?.depends_on?.["exposure-check"]).toEqual({
        condition: "service_completed_successfully",
        required: true,
      });
      expect(services["exposure-check"]?.entrypoint).toEqual([
        "sh",
        "/config/start-sidecar.sh",
        prefix,
        "--check",
      ]);
      expect(services["exposure-check"]?.environment?.MACROS_EXPOSURE).toBe(exposure || "tailnet");
    }
  });

  it("deploys without ALERT_WEBHOOK_URL, which the app then reads as unset", () => {
    const { services } = resolved(["compose.yaml"], undefined, ["ALERT_WEBHOOK_URL"]);
    for (const name of ["server", "worker", "migrate"]) {
      expect(services[name]?.environment?.ALERT_WEBHOOK_URL, name).toBe("");
    }
  });

  it("deploys without ADMIN_ENABLED, which the server then reads as off, and passes a set value through", () => {
    for (const files of [["compose.yaml"], ["compose.yaml", "compose.option-b.yaml"]]) {
      expect(resolved(files).services.server?.environment?.ADMIN_ENABLED, files.join()).toBe("");
    }
    const on = resolved(["compose.yaml"], undefined, [], { ADMIN_ENABLED: "true" });
    expect(on.services.server?.environment?.ADMIN_ENABLED).toBe("true");
  });
});
