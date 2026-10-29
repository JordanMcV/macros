import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The deploy scripts, run against a fake docker CLI (test/fixtures/fake-docker) that accepts only the
// expected calls, so they are tested without a Docker daemon. test/fixtures/flock stands in for
// util-linux flock where the host has none (macOS); it comes last on PATH, so a real one wins.
const repo = fileURLToPath(new URL("../..", import.meta.url));
const fakeDocker = fileURLToPath(new URL("./fixtures/fake-docker", import.meta.url));
const flockFallback = fileURLToPath(new URL("./fixtures/flock", import.meta.url));
const PATH = `${fakeDocker}:${process.env.PATH}:${flockFallback}`;
const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "macros-script-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(script: string, args: string[], env: Record<string, string> = {}) {
  const dir = temp();
  const logFile = join(dir, "docker.log");
  const result = spawnSync("bash", [script, ...args], {
    env: { PATH, HOME: dir, FAKE_DOCKER_LOG: logFile, ...env },
    encoding: "utf8",
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(logFile, "utf8").trim().split("\n");
  } catch {}
  return { ...result, calls, phases: calls.map((call) => call.split(" ")[0]) };
}

describe("deploy/restore-test.sh", () => {
  const script = join(repo, "deploy/restore-test.sh");
  const dump = () => {
    const file = join(temp(), "2026-11-02.dump");
    writeFileSync(file, "PGDMP fake");
    return file;
  };
  const SEQUENCE = [
    "config",
    "cleanup",
    "up",
    "list",
    "restore",
    "migrate",
    "checks",
    "probe",
    "probe",
    "revoke",
    "verify",
    "cleanup",
  ];

  it("passes after the required calls, in order, with their arguments", () => {
    const result = run(script, [dump()]);
    expect(result.stdout).toContain("RESTORE TEST: PASS");
    expect(result.status).toBe(0);
    expect(result.phases).toEqual(SEQUENCE);
  });

  it.each(SEQUENCE.slice(0, -1).filter((phase) => phase !== "cleanup"))(
    "fails when %s fails, and still tears the stack down",
    (phase) => {
      const result = run(script, [dump()], { FAKE_FAIL_PHASE: phase });
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("PASS");
      expect(result.calls.some((call) => call.startsWith("REFUSED"))).toBe(false);
      expect(result.phases.at(-1)).toBe(phase === "config" ? "config" : "cleanup");
    },
  );

  it("refuses a call it does not expect, and a call out of order", () => {
    const log = join(temp(), "docker.log");
    const call = (args: string[]) =>
      spawnSync(join(fakeDocker, "docker"), args, { env: { PATH, FAKE_DOCKER_LOG: log }, encoding: "utf8" });
    expect(call(["ps"]).status).toBe(97);
    const compose = [
      "compose",
      "--project-name",
      "macros-restore-test",
      "-f",
      join(repo, "deploy/compose.restore-test.yaml"),
    ];
    expect(call([...compose, "up", "-d", "--wait", "postgres"]).status).toBe(98);
    expect(
      call([...compose, "exec", "-T", "postgres", "pg_restore", "-U", "macros", "-d", "macros"]).status,
    ).toBe(97);
    expect(
      call(["compose", "--project-name", "macros", "-f", join(repo, "deploy/compose.yaml"), "down", "-v"])
        .status,
    ).toBe(97);
  });

  it("pins its own project name even when COMPOSE_PROJECT_NAME points at production", () => {
    const result = run(script, [dump()], { COMPOSE_PROJECT_NAME: "macros" });
    expect(result.status).toBe(0);
    expect(result.phases).toEqual(SEQUENCE);
  });

  it("refuses to run, and removes nothing, when the project resolves to another name", () => {
    const result = run(script, [dump()], { FAKE_PROJECT_NAME: "macros" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to run");
    expect(result.phases).toEqual(["config"]);
  });

  it("fails when the checks return fewer rows than expected", () => {
    const result = run(script, [dump()], { FAKE_CHECK_ROWS: "4" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("expected 6 check rows, got 4");
  });
});

describe("deploy/backup/macros-backup-items.sh", () => {
  const items = join(repo, "deploy/backup/macros-backup-items.sh");
  // The items run inside backup.sh's try, within an if, where errexit is off. This harness does the same.
  const harness = (item: string, nas: string, stubs: string) => `
    set -euo pipefail
    NAS_ROOT="${nas}"; STAGE="${nas}/stage"; PROFILE=host; DATE=2026-11-01; DAILY_KEEP=7; WEEKLY_KEEP=4
    DOW="\${DOW:-3}"
    log() { printf '%s\\n' "$*"; }
    source "${items}"
    ${stubs}
    if ${item}; then echo RESULT=ok; else echo RESULT=failed; fi`;
  const options = (nas: string, env: Record<string, string>) => ({
    env: { PATH, HOME: nas, ...env },
    encoding: "utf8" as const,
  });
  function backup(env: Record<string, string> = {}, stubs = "", nas = temp()) {
    return { ...spawnSync("bash", ["-c", harness("backup_macros_db", nas, stubs)], options(nas, env)), nas };
  }
  const daily = (nas: string) => join(nas, "host/macros-db/daily");
  const weekly = (nas: string) => join(nas, "host/macros-db/weekly");
  const partials = (nas: string) =>
    [...readdirSync(daily(nas)), ...readdirSync(weekly(nas))].filter((name) => name.includes(".partial"));
  function oldDumps(nas: string, days: number) {
    mkdirSync(daily(nas), { recursive: true });
    for (let day = 1; day <= days; day++) writeFileSync(join(daily(nas), `2026-10-0${day}.dump`), "old");
  }

  it("publishes the daily dump, and on Sunday the weekly copy, with no temporary files left", () => {
    const { stdout, nas } = backup({ DOW: "7" });
    expect(stdout).toContain("RESULT=ok");
    expect(readdirSync(daily(nas))).toEqual(["2026-11-01.dump"]);
    expect(readdirSync(weekly(nas))).toEqual(["2026-11-01.dump"]);
  });

  it.each([
    ["pg_dump", { FAKE_FAIL_PHASE: "dump" }, ""],
    ["pg_restore --list", { FAKE_FAIL_PHASE: "dump-list" }, ""],
    ["the rename of the daily dump", {}, "mv() { return 1; }"],
    ["the weekly copy", { DOW: "7" }, "cp() { return 1; }"],
    [
      "the weekly rename",
      { DOW: "7" },
      'mv() { case "$2" in */weekly/*) return 1;; *) command mv "$@";; esac; }',
    ],
  ])("fails the item when %s fails, and leaves no temporary file", (_label, env, stubs) => {
    const { stdout, nas } = backup(env, stubs);
    expect(stdout).toContain("RESULT=failed");
    expect(partials(nas)).toEqual([]);
  });

  it("keeps the newest dumps when pruning", () => {
    const nas = temp();
    oldDumps(nas, 8);
    expect(backup({}, "", nas).stdout).toContain("RESULT=ok");
    expect(readdirSync(daily(nas)).sort()).toEqual(
      [
        "2026-10-04.dump",
        "2026-10-05.dump",
        "2026-10-06.dump",
        "2026-10-07.dump",
        "2026-10-08.dump",
        "2026-11-01.dump",
        "2026-10-03.dump",
      ].sort(),
    );
  });

  it.each([
    ["the sorted listing fails", "sort() { return 1; }"],
    ["a delete fails", "rm() { return 1; }"],
  ])("fails the item, and deletes nothing more, when %s", (_label, stubs) => {
    const nas = temp();
    oldDumps(nas, 8);
    expect(backup({}, stubs, nas).stdout).toContain("RESULT=failed");
    expect(readdirSync(daily(nas))).toContain("2026-10-01.dump");
  });

  it("removes temporary files a killed run left more than a day ago, and no others", () => {
    const nas = temp();
    mkdirSync(daily(nas), { recursive: true });
    const stale = join(daily(nas), "2026-10-30.dump.partial.AbC123");
    const fresh = join(daily(nas), "2026-10-31.dump.partial.XyZ789");
    writeFileSync(stale, "half");
    writeFileSync(fresh, "half");
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    utimesSync(stale, twoDaysAgo, twoDaysAgo);
    expect(backup({}, "", nas).stdout).toContain("RESULT=ok");
    expect(readdirSync(daily(nas)).sort()).toEqual(["2026-10-31.dump.partial.XyZ789", "2026-11-01.dump"]);
  });

  it("lets one run at a time publish: an overlapping run fails on the lock", async () => {
    const nas = temp();
    const env = { FAKE_PG_DUMP_SLEEP: "3", MACROS_LOCK_WAIT: "1" };
    const start = () =>
      new Promise<string>((resolve) => {
        const child = spawn("bash", ["-c", harness("backup_macros_db", nas, "")], {
          ...options(nas, env),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (chunk) => {
          out += chunk;
        });
        child.on("close", () => resolve(out));
      });
    const first = start();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const outputs = await Promise.all([first, start()]);
    expect(outputs[0]).toContain("RESULT=ok");
    expect(outputs[1]).toContain("RESULT=failed");
    expect(outputs[1]).toContain("another run holds");
    expect(readdirSync(daily(nas))).toEqual(["2026-11-01.dump"]);
  }, 20_000);

  describe("the Tailscale state", () => {
    const copied = 'root_copy() { mkdir -p "$2" && echo state > "$2/tailscaled.state"; }';
    const tailscale = (stubs: string) => {
      const nas = temp();
      mkdirSync(join(nas, "stage"), { recursive: true });
      return spawnSync("bash", ["-c", harness("backup_macros_tailscale", nas, stubs)], options(nas, {}))
        .stdout;
    };

    it("passes when the staged copy belongs to this user", () => {
      expect(tailscale(copied)).toContain("RESULT=ok");
    });

    it("fails when root_copy fails", () => {
      expect(tailscale("root_copy() { return 1; }")).toContain("RESULT=failed");
    });

    it("fails when root_copy's chown left the copy with another owner", () => {
      const out = tailscale(
        `${copied}\n    id() { case "$1" in -u) echo 99999;; *) command id "$@";; esac; }`,
      );
      expect(out).toContain("RESULT=failed");
      expect(out).toContain("is not owned by");
    });
  });
});
