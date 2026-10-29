import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The deploy scripts, run against a fake docker CLI (test/fixtures/fake-docker), so they are tested
// without a Docker daemon.
const repo = fileURLToPath(new URL("../..", import.meta.url));
const fakeDocker = fileURLToPath(new URL("./fixtures/fake-docker", import.meta.url));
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
    env: { PATH: `${fakeDocker}:${process.env.PATH}`, HOME: dir, FAKE_DOCKER_LOG: logFile, ...env },
    encoding: "utf8",
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(logFile, "utf8").trim().split("\n");
  } catch {}
  return { ...result, calls };
}

describe("deploy/restore-test.sh", () => {
  const script = join(repo, "deploy/restore-test.sh");
  const dump = () => {
    const file = join(temp(), "2026-11-02.dump");
    writeFileSync(file, "PGDMP fake");
    return file;
  };

  it("passes when every query answers as expected", () => {
    const result = run(script, [dump()]);
    expect(result.stdout).toContain("RESTORE TEST: PASS");
    expect(result.status).toBe(0);
    expect(result.calls.every((call) => call.includes("--project-name macros-restore-test"))).toBe(true);
  });

  it("pins its own project name even when COMPOSE_PROJECT_NAME points at production", () => {
    const result = run(script, [dump()], { COMPOSE_PROJECT_NAME: "macros" });
    expect(result.status).toBe(0);
    expect(
      result.calls
        .filter((call) => call.includes(" down "))
        .every((call) => call.includes("--project-name macros-restore-test")),
    ).toBe(true);
  });

  it("refuses to run, and removes nothing, when the project resolves to another name", () => {
    const result = run(script, [dump()], { FAKE_PROJECT_NAME: "macros" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to run");
    expect(result.calls.some((call) => call.includes(" down"))).toBe(false);
  });

  it("fails when a query fails, instead of passing on zero rows", () => {
    const result = run(script, [dump()], { FAKE_PSQL_FAIL: "1" });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("PASS");
  });

  it("fails when the checks return fewer rows than expected", () => {
    const result = run(script, [dump()], { FAKE_CHECK_ROWS: "4" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("expected 6 check rows, got 4");
  });
});

describe("deploy/backup/macros-backup-items.sh", () => {
  // The items run inside backup.sh's try, within an if, where errexit is off. This harness does the same.
  function backup(dow: string, stubs = "", nas = temp()) {
    const harness = `
      set -euo pipefail
      NAS_ROOT="${nas}"; PROFILE=host; DATE=2026-11-01; DOW=${dow}; DAILY_KEEP=7; WEEKLY_KEEP=4
      log() { printf '%s\\n' "$*"; }
      source "${join(repo, "deploy/backup/macros-backup-items.sh")}"
      ${stubs}
      if backup_macros_db; then echo RESULT=ok; else echo RESULT=failed; fi`;
    const result = spawnSync("bash", ["-c", harness], {
      env: { PATH: `${fakeDocker}:${process.env.PATH}`, HOME: nas },
      encoding: "utf8",
    });
    return { ...result, nas };
  }

  it("publishes the daily dump, and on Sunday the weekly copy, with no partial files left", () => {
    const { stdout, nas } = backup("7");
    expect(stdout).toContain("RESULT=ok");
    expect(readdirSync(join(nas, "host/macros-db/daily"))).toEqual(["2026-11-01.dump"]);
    expect(readdirSync(join(nas, "host/macros-db/weekly"))).toEqual(["2026-11-01.dump"]);
  });

  it.each([
    ["the rename of the daily dump", "mv() { return 1; }", "3"],
    ["the weekly copy", "cp() { return 1; }", "7"],
    ["pruning", "rm() { return 1; }", "3"],
  ])("fails the item when %s fails", (_label, stub, dow) => {
    const nas = temp();
    if (_label === "pruning") {
      for (let day = 1; day <= 8; day++) {
        const daily = join(nas, "host/macros-db/daily");
        spawnSync("mkdir", ["-p", daily]);
        writeFileSync(join(daily, `2026-10-0${day}.dump`), "old");
      }
    }
    expect(backup(dow, stub, nas).stdout).toContain("RESULT=failed");
  });

  it("fails and leaves no partial file when pg_dump fails", () => {
    const nas = temp();
    const result = spawnSync(
      "bash",
      [
        "-c",
        `
      NAS_ROOT="${nas}"; PROFILE=host; DATE=2026-11-01; DOW=3; DAILY_KEEP=7; WEEKLY_KEEP=4
      log() { :; }
      source "${join(repo, "deploy/backup/macros-backup-items.sh")}"
      if backup_macros_db; then echo RESULT=ok; else echo RESULT=failed; fi`,
      ],
      {
        env: { PATH: `${fakeDocker}:${process.env.PATH}`, HOME: nas, FAKE_PG_DUMP_FAIL: "1" },
        encoding: "utf8",
      },
    );
    expect(result.stdout).toContain("RESULT=failed");
    expect(readdirSync(join(nas, "host/macros-db/daily"))).toEqual([]);
  });
});
