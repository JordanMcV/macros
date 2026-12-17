import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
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

  describe("the fake docker", () => {
    const compose = [
      "compose",
      "--project-name",
      "macros-restore-test",
      "-f",
      join(repo, "deploy/compose.restore-test.yaml"),
    ];
    const psql = [
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "macros",
      "-d",
      "macros",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
    ];
    // A fresh log per fake, so each starts at the top of the restore-test order.
    const fake = () => {
      const log = join(temp(), "docker.log");
      return (args: string[], input = "") =>
        spawnSync(join(fakeDocker, "docker"), args, {
          env: { PATH, FAKE_DOCKER_LOG: log },
          input,
          encoding: "utf8",
        }).status;
    };

    it("refuses a call it does not expect, and a call out of order", () => {
      const call = fake();
      expect(call(["ps"])).toBe(97);
      expect(call([...compose, "up", "-d", "--wait", "postgres"])).toBe(98);
      expect(call([...compose, "exec", "-T", "postgres", "pg_restore", "-U", "macros", "-d", "macros"])).toBe(
        97,
      );
      expect(
        call(["compose", "--project-name", "macros", "-f", join(repo, "deploy/compose.yaml"), "down", "-v"]),
      ).toBe(97);
    });

    it("matches arguments by position and count, so a whole command in one argument is refused", () => {
      const call = fake();
      expect(call([...compose, "config --format json"])).toBe(97);
      expect(call([...compose, "config", "--format", "json", "extra"])).toBe(97);
      expect(call([...compose, "config", "--format", "json"])).toBe(0);
      expect(call([...compose, "--profile", "migrate", "down", "-v"])).toBe(0);
      expect(call([...compose, "up", "-d", "--wait", "postgres"])).toBe(0);
      expect(call([...compose, "exec", "-T", "postgres", "pg_restore", "--list"], "PGDMP x")).toBe(0);
      expect(
        call(
          [
            ...compose,
            "exec",
            "-T",
            "postgres",
            "pg_restore",
            "-U",
            "macros",
            "-d",
            "macros",
            "--no-owner",
            "--exit-on-error",
          ],
          "PGDMP x",
        ),
      ).toBe(0);
      expect(call([...compose, "--profile", "migrate", "run", "--rm", "migrate"])).toBe(0);
      expect(call([...compose, ...psql], "WITH checks AS (select 1)")).toBe(0);
      // The SQL after -c must be one argument.
      expect(
        call([...compose, ...psql, "-c", "select", "to_regclass('public.foods')", "is", "not", "null"]),
      ).toBe(97);
      expect(call([...compose, ...psql, "-c", "select to_regclass('public.foods') is not null"])).toBe(0);
    });

    it("refuses an archive that is not a pg_dump archive", () => {
      expect(fake()(["exec", "-i", "macros-postgres-1", "pg_restore", "--file=/dev/null"], "")).toBe(97);
      expect(
        fake()(["exec", "-i", "macros-postgres-1", "pg_restore", "--file=/dev/null"], "not a dump"),
      ).toBe(97);
      expect(fake()(["exec", "-i", "macros-postgres-1", "pg_restore", "--file=/dev/null"], "PGDMP x")).toBe(
        0,
      );
    });
  });

  it.each([
    ["an empty archive", ""],
    ["a file that is not a pg_dump archive", "plain text, not a dump"],
  ])("fails on %s", (_label, content) => {
    const file = join(temp(), "2026-11-02.dump");
    writeFileSync(file, content);
    const result = run(script, [file]);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("PASS");
  });

  it.each([[[]], [["--keep"]]])("refuses to run without a dump file: %j", (args) => {
    const result = run(script, args);
    expect(result.status).toBe(64);
    expect(result.stderr).toContain("usage:");
    expect(result.calls).toEqual([]);
  });

  it("fails when the revocation SQL is incomplete", () => {
    // A copy of deploy/ whose revocation only moves the epoch.
    const copy = join(temp(), "deploy");
    cpSync(join(repo, "deploy"), copy, { recursive: true });
    writeFileSync(
      join(copy, "restore/revoke-restored-auth.sql"),
      "BEGIN;\nUPDATE user_profiles SET auth_epoch = auth_epoch + 1;\nCOMMIT;\n",
    );
    const result = run(join(copy, "restore-test.sh"), [dump()]);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("PASS");
    expect(result.calls.some((call) => call.startsWith("REFUSED(97)") && call.includes("-q"))).toBe(true);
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

describe("deploy/backup.sh", () => {
  const items = join(repo, "deploy/backup.sh");
  // main runs each item within an if, where errexit is off. This harness sources the script, which
  // does not run main, and does the same with one item.
  const harness = (item: string, nas: string, stubs: string) => `
    set -euo pipefail
    BACKUP_DIR="${nas}"; MACROS_DATA_DIR="\${MACROS_DATA_DIR-${nas}/data}"
    DATE=2026-11-01; DAILY_KEEP=7; WEEKLY_KEEP=4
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
  const daily = (nas: string) => join(nas, "macros-db/daily");
  const weekly = (nas: string) => join(nas, "macros-db/weekly");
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
    ["pg_restore decoding the dump", { FAKE_FAIL_PHASE: "dump-read" }, ""],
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

  it("fails an empty dump before decoding it", () => {
    const { stdout, nas } = backup(
      {},
      'docker() { case "$*" in *pg_dump*) return 0;; *) echo DECODED; command docker "$@";; esac; }',
    );
    expect(stdout).toContain("RESULT=failed");
    expect(stdout).toContain("is empty");
    expect(stdout).not.toContain("DECODED");
    expect(partials(nas)).toEqual([]);
  });

  it.each([
    ["daily", {}, daily],
    ["weekly", { DOW: "7" }, weekly],
  ])("fails, and leaves no file behind, when the %s dump path is a directory", (_label, env, at) => {
    const nas = temp();
    const blocked = join(at(nas), "2026-11-01.dump");
    mkdirSync(blocked, { recursive: true });
    const { stdout } = backup(env, "", nas);
    expect(stdout).toContain("RESULT=failed");
    expect(stdout).toContain("is a directory");
    expect(readdirSync(blocked)).toEqual([]);
    expect(partials(nas)).toEqual([]);
  });

  it("publishes the dump and logs the size as unknown when du fails", () => {
    const { stdout, nas } = backup({}, "du() { return 1; }");
    expect(stdout).toContain("RESULT=ok");
    expect(stdout).toContain("macros dump published, size unknown");
    expect(readdirSync(daily(nas))).toEqual(["2026-11-01.dump"]);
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

  it("counts and deletes only regular files named like its own dumps", () => {
    const nas = temp();
    oldDumps(nas, 7);
    const odd = ["notes.dump", "2026-10-09.dump.bak", "a\n2026-10-01.dump"];
    for (const name of odd) writeFileSync(join(daily(nas), name), "other");
    mkdirSync(join(daily(nas), "2026-09-30.dump"));
    expect(backup({}, "", nas).stdout).toContain("RESULT=ok");
    const left = readdirSync(daily(nas));
    expect(left).toEqual(expect.arrayContaining([...odd, "2026-09-30.dump", "2026-11-01.dump"]));
    expect(left).not.toContain("2026-10-01.dump");
    expect(left).toHaveLength(odd.length + 1 + 7);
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
    const tailscale = (stubs: string, existing = false, nas = temp(), env: Record<string, string> = {}) => {
      if (existing) mkdirSync(join(nas, "macros-tailscale.new"), { recursive: true });
      return spawnSync("bash", ["-c", harness("backup_macros_tailscale", nas, stubs)], options(nas, env))
        .stdout;
    };

    it("passes when the staged copy belongs to this user, and replaces the copy of the run before", () => {
      const nas = temp();
      mkdirSync(join(nas, "macros-tailscale"));
      writeFileSync(join(nas, "macros-tailscale/stale.txt"), "from the run before");
      const from = 'root_copy() { echo "FROM=$1"; mkdir -p "$2" && echo state > "$2/tailscaled.state"; }';
      expect(tailscale(from, false, nas)).toContain(`FROM=${nas}/data/tailscale\nRESULT=ok`);
      expect(readdirSync(join(nas, "macros-tailscale"))).toEqual(["tailscaled.state"]);
      expect(existsSync(join(nas, "macros-tailscale.new"))).toBe(false);
    });

    it("fails, without copying, when MACROS_DATA_DIR is not set", () => {
      const out = tailscale("root_copy() { echo COPIED; }", false, temp(), { MACROS_DATA_DIR: "" });
      expect(out).toContain("RESULT=failed");
      expect(out).toContain("set MACROS_DATA_DIR");
      expect(out).not.toContain("COPIED");
    });

    it("keeps the copy of the run before when the new copy fails its checks", () => {
      const nas = temp();
      mkdirSync(join(nas, "macros-tailscale"));
      writeFileSync(join(nas, "macros-tailscale/tailscaled.state"), "good");
      expect(tailscale('root_copy() { mkdir -p "$2" && : > "$2/tailscaled.state"; }', false, nas)).toContain(
        "RESULT=failed",
      );
      expect(readFileSync(join(nas, "macros-tailscale/tailscaled.state"), "utf8")).toBe("good");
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

    it.each([
      ["no state file", 'root_copy() { mkdir -p "$2" && echo cert > "$2/macros.crt"; }'],
      ["an empty state file", 'root_copy() { mkdir -p "$2" && : > "$2/tailscaled.state"; }'],
      ["a state directory", 'root_copy() { mkdir -p "$2/tailscaled.state"; }'],
    ])("fails when the staged copy has %s", (_label, stubs) => {
      const out = tailscale(stubs);
      expect(out).toContain("RESULT=failed");
      expect(out).toContain("no readable tailscaled.state");
    });

    it("removes the staging copy that a killed run left, then copies", () => {
      const nas = temp();
      mkdirSync(join(nas, "macros-tailscale.new"));
      writeFileSync(join(nas, "macros-tailscale.new/half.txt"), "from a killed run");
      const out = tailscale(copied, false, nas);
      expect(out).toContain("removed the staging copy");
      expect(out).toContain("RESULT=ok");
      expect(readdirSync(join(nas, "macros-tailscale"))).toEqual(["tailscaled.state"]);
    });

    it("removes a staging copy that belongs to root, as a run killed before the chown leaves it", () => {
      const nas = temp();
      mkdirSync(join(nas, "macros-tailscale.new"));
      const rootOwned = 'rm() { return 1; }\n    sudo() { echo "SUDO $*"; shift; command "$@"; }';
      const out = tailscale(`${copied}\n    ${rootOwned}`, false, nas);
      expect(out).toContain(`SUDO -n rm -rf -- ${nas}/macros-tailscale.new`);
      expect(out).toContain("RESULT=ok");
    });

    it("puts back the copy that a run killed between the two moves had set aside", () => {
      const nas = temp();
      mkdirSync(join(nas, "macros-tailscale.old"));
      writeFileSync(join(nas, "macros-tailscale.old/tailscaled.state"), "good");
      expect(tailscale("root_copy() { return 1; }", false, nas)).toContain("RESULT=failed");
      expect(readFileSync(join(nas, "macros-tailscale/tailscaled.state"), "utf8")).toBe("good");
      expect(existsSync(join(nas, "macros-tailscale.old"))).toBe(false);
    });

    it("keeps the copy of the run before when the new copy cannot take its place", () => {
      const nas = temp();
      mkdirSync(join(nas, "macros-tailscale"));
      writeFileSync(join(nas, "macros-tailscale/tailscaled.state"), "good");
      const failingMove = 'mv() { case "$1" in *.new) return 1 ;; *) command mv "$@" ;; esac; }';
      expect(tailscale(`${copied}\n    ${failingMove}`, false, nas)).toContain("RESULT=failed");
      expect(readFileSync(join(nas, "macros-tailscale/tailscaled.state"), "utf8")).toBe("good");
      expect(existsSync(join(nas, "macros-tailscale.old"))).toBe(false);
    });

    it("fails, without copying, when MACROS_DATA_DIR is not an absolute path", () => {
      const out = tailscale("root_copy() { echo COPIED; }", false, temp(), { MACROS_DATA_DIR: "data" });
      expect(out).toContain("RESULT=failed");
      expect(out).toContain("absolute path");
      expect(out).not.toContain("COPIED");
    });
  });
});

describe("deploy/backup.sh, run as a command", () => {
  const script = join(repo, "deploy/backup.sh");

  it.each([[[]], [["--help"]], [["a", "b"]]])("prints its usage for the arguments %j", (args) => {
    const result = run(script, args);
    expect(result.status).toBe(64);
    expect(result.stderr).toContain("usage:");
    expect(result.calls).toEqual([]);
  });

  it.each([
    ["DAILY_KEEP", "0"],
    ["DAILY_KEEP", "-1"],
    ["WEEKLY_KEEP", "two"],
    ["DAILY_KEEP", "18446744073709551616"],
  ])("refuses %s=%s before it writes anything", (name, value) => {
    const target = join(temp(), "target");
    const result = run(script, [target], { [name]: value });
    expect(result.status).toBe(64);
    expect(result.stderr).toContain("whole numbers from 1 to 9999");
    expect(existsSync(target)).toBe(false);
    expect(result.calls).toEqual([]);
  });

  it("lets one run at a time use a target directory", async () => {
    const target = temp();
    const start = (env: Record<string, string>) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn("bash", [script, target], {
          env: { PATH, HOME: target, MACROS_DATA_DIR: "", ...env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (chunk) => {
          out += chunk;
        });
        child.on("close", (code) => resolve({ code, out }));
      });
    const first = start({ FAKE_PG_DUMP_SLEEP: "3" });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const second = await start({ MACROS_LOCK_WAIT: "0" });
    expect(second.code).toBe(1);
    expect(second.out).toContain("another run holds");
    expect(second.out).not.toContain("backup_macros_db");
    expect((await first).out).toContain("ok      backup_macros_db");
  });

  it("writes the dump, reports the Tailscale state it could not copy, and exits non-zero", () => {
    const target = temp();
    const result = run(script, [target], { MACROS_DATA_DIR: "" });
    expect(result.stdout).toContain("ok      backup_macros_db");
    expect(result.stdout).toContain("FAILED  backup_macros_tailscale");
    expect(result.stdout).toContain("ERROR: 1 item(s) failed");
    expect(result.status).toBe(1);
    expect(readdirSync(join(target, "macros-db/daily"))).toHaveLength(1);
  });
});
