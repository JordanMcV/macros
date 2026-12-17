import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// Plan step P2.2: the sidecar serves on the tailnet only unless MACROS_EXPOSURE is exactly "funnel".
const deploy = fileURLToPath(new URL("../../deploy", import.meta.url));
const config = (name: string) => JSON.parse(readFileSync(join(deploy, "tailscale", name), "utf8"));

describe("the Serve configs", () => {
  it.each([["serve-tailnet.json", "http://server"]])(
    "%s serves the one listener on 443 on the tailnet and has no AllowFunnel anywhere",
    (name, target) => {
      const text = readFileSync(join(deploy, "tailscale", name), "utf8");
      expect(text).not.toMatch(/funnel/i);
      expect(config(name)).toEqual({
        TCP: { "443": { HTTPS: true } },
        Web: { "${TS_CERT_DOMAIN}:443": { Handlers: { "/": { Proxy: `${target}:3001` } } } },
      });
    },
  );

  it.each([["serve-funnel.json", "serve-tailnet.json"]])(
    "%s differs from %s only by Funnel on 443",
    (funnel, tailnet) => {
      const { AllowFunnel, ...rest } = config(funnel);
      expect(AllowFunnel).toEqual({ "${TS_CERT_DOMAIN}:443": true });
      expect(rest).toEqual(config(tailnet));
    },
  );
});

// The sidecar's entrypoint, run with sh and, when Docker is up, inside the pinned sidecar image.
// MACROS_CONTAINERBOOT=env makes the final exec print the environment containerboot would get.
const hasDocker = spawnSync("docker", ["compose", "version"]).status === 0;
const SIDECAR_IMAGE = "tailscale/tailscale:v1.104.4";
const emptyDir = mkdtempSync(join(tmpdir(), "macros-serve-empty-"));
// A state directory of a node that has registered, and an empty env file for compose.
const stateDir = mkdtempSync(join(tmpdir(), "macros-serve-state-"));
writeFileSync(join(stateDir, "tailscaled.state"), "{}");
const emptyEnvFile = join(stateDir, "empty.env");
writeFileSync(emptyEnvFile, "");
afterAll(() => {
  rmSync(emptyDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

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
              "-v",
              `${stateDir}:/state:ro`,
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
      TS_AUTHKEY: "tskey-test",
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

  runIf.each(["", "option-a", "option-b", "../serve", "serve-funnel"])("refuses the layout %j", (prefix) => {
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

  runIf("refuses a first start with no auth key and no node state", () => {
    const result = start("serve", "tailnet", {
      TS_AUTHKEY: "",
      TS_STATE_DIR: _label === "sh" ? emptyDir : "/empty",
    });
    expect(result.status).toBe(1);
    expect(exported(result.stdout)).toBeUndefined();
  });

  runIf("starts with no auth key when the node has its state", () => {
    const result = start("serve", "tailnet", {
      TS_AUTHKEY: "",
      TS_STATE_DIR: _label === "sh" ? stateDir : "/state",
    });
    expect(result.status, result.stdout).toBe(0);
    expect(exported(result.stdout)).toBe(`${dir(_label)}/serve-tailnet.json`);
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

// The resolved stack, as compose would deploy it. compose config reads the files only.
describe.skipIf(!hasDocker)("docker compose config", () => {
  const STACK_ENV = {
    POSTGRES_PASSWORD: "config-check",
    TZ: "Europe/Dublin",
    ALERT_WEBHOOK_URL: "https://hooks.example/config-check",
    PUBLIC_ORIGIN: "https://macros.example.ts.net",
    RP_ID: "macros.example.ts.net",
    BETTER_AUTH_SECRET: "config-check-config-check-config-check",
    TS_AUTHKEY: "config-check",
    MACROS_DATA_DIR: "/srv/macros",
  };
  type Service = {
    entrypoint?: string[];
    environment?: Record<string, string | null>;
    volumes?: { source?: string; target?: string }[];
    depends_on?: Record<string, { condition?: string }>;
  };

  function compose(exposure?: string, without: string[] = [], extra = {}) {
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
        // An explicit empty env file, so a developer's own .env never reaches these checks.
        "--env-file",
        emptyEnvFile,
        "-f",
        join(deploy, "compose.yaml"),
        "config",
        "--format",
        "json",
      ],
      { env, encoding: "utf8" },
    );
    return result;
  }
  function resolved(exposure?: string, without: string[] = [], extra = {}) {
    const result = compose(exposure, without, extra);
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { services: Record<string, Service> };
  }

  it("starts the sidecar through the wrapper, behind the deploy-time check", () => {
    const prefix = "serve";
    for (const exposure of [undefined, "", "tailnet", "funnel", "Funnel"]) {
      const { services } = resolved(exposure);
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
    const { services } = resolved(undefined, ["ALERT_WEBHOOK_URL"]);
    for (const name of ["server", "worker", "migrate"]) {
      expect(services[name]?.environment?.ALERT_WEBHOOK_URL, name).toBe("");
    }
  });

  it("keeps the database and the sidecar state under MACROS_DATA_DIR, and refuses to deploy without it", () => {
    const { services } = resolved();
    expect(services.postgres?.volumes?.map((volume) => volume.source)).toEqual(["/srv/macros/postgres"]);
    expect(services.tailscale?.volumes?.map((volume) => volume.source)).toContain("/srv/macros/tailscale");
    const missing = compose(undefined, ["MACROS_DATA_DIR"]);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("set MACROS_DATA_DIR");
  });

  it("resolves without TS_AUTHKEY; the sidecar's entrypoint decides whether the node can start", () => {
    expect(resolved(undefined, ["TS_AUTHKEY"]).services.tailscale?.environment?.TS_AUTHKEY).toBe("");
  });

  it("builds for the host's own platform", () => {
    const { services } = resolved() as unknown as { services: Record<string, { platform?: string }> };
    for (const name of ["server", "worker", "migrate"])
      expect(services[name]?.platform, name).toBeUndefined();
  });

  it("passes an assistant setting to the server only when it is set", () => {
    expect(resolved().services.server?.environment?.ASSISTANT_MODEL ?? null).toBeNull();
    const set = resolved(undefined, [], { ASSISTANT_MODEL: "example/model", ASSISTANT_WEB: "off" });
    expect(set.services.server?.environment).toMatchObject({
      ASSISTANT_MODEL: "example/model",
      ASSISTANT_WEB: "off",
    });
    expect(set.services.worker?.environment).not.toHaveProperty("ASSISTANT_MODEL");
  });
});
