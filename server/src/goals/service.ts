import {
  GOAL_KEYS,
  type Goal,
  type GoalKey,
  goalForDate,
  localDate,
  mcpSchemas,
  type Result,
} from "@macros/shared";
import { z } from "zod";
import { runOperation } from "../ledger/run.ts";
import type { Goal as GoalRecord } from "../repository/diary.ts";
import { databaseNow, dataFor, type Executor, type UserScope } from "../repository/index.ts";

export interface GoalServiceDeps {
  db: Executor;
  scope: UserScope;
  // The profile time zone: "today" is the user's local date by the database clock.
  timeZone: string;
}

export type GoalError = { code: string; message: string } & Record<string, unknown>;

// The web contract's shapes (web/src/api/diary-contract.ts).
export type GoalValues = Record<GoalKey, number | null>;
export type GoalRow = GoalValues & { effective_from: string };
export interface Goals {
  today: string;
  current: GoalRow | null;
  history: GoalRow[];
}

export const MAX_GOAL_ENERGY_KCAL = 10_000;
export const MAX_GOAL_MACRO_G = 2_000;

const macro = z.number().min(0).max(MAX_GOAL_MACRO_G).nullable().default(null);

// energy_kcal is required; a null macro means no target for it.
export const setGoalInput = z.strictObject({
  idempotency_key: mcpSchemas.idempotencyKey,
  effective_from: mcpSchemas.isoDate,
  energy_kcal: z.number().min(0).max(MAX_GOAL_ENERGY_KCAL),
  protein_g: macro,
  carbohydrate_g: macro,
  fat_g: macro,
});

export function goalService(deps: GoalServiceDeps) {
  const { db, scope } = deps;

  async function read(executor: Executor): Promise<Goals> {
    const today = localDate(await databaseNow(executor), deps.timeZone);
    const rows = (await dataFor(executor, scope).goals.list()).map(toRow);
    const current = goalForDate(rows.map(toShared), today);
    return {
      today,
      current: current ? (rows.find((row) => row.effective_from === current.effective_from) ?? null) : null,
      history: [...rows].sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1)),
    };
  }

  return {
    get: (): Promise<Goals> => read(db),

    // The logged days a goal from `effective_from` restates, for the warning before a backdated
    // save (SDD 14). Logged: at least one live entry, or completed.
    async impact(
      effectiveFrom: string,
    ): Promise<Result<{ effective_from: string; logged_days: number }, GoalError>> {
      if (!mcpSchemas.isoDate.safeParse(effectiveFrom).success) {
        return {
          ok: false,
          error: { code: "invalid_request", message: "effective_from must be YYYY-MM-DD." },
        };
      }
      const today = localDate(await databaseNow(db), deps.timeZone);
      const days =
        effectiveFrom > today ? [] : await dataFor(db, scope).days.loggedDates(effectiveFrom, today);
      return { ok: true, value: { effective_from: effectiveFrom, logged_days: days.length } };
    },

    // Sets the goal from effective_from on, replacing that date's row whole. Not undoable; the user
    // sets it again.
    async set(raw: z.input<typeof setGoalInput>): Promise<Result<Goals, GoalError>> {
      const parsed = setGoalInput.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: { code: "invalid_request", message: z.prettifyError(parsed.error) } };
      }
      const input = parsed.data;
      const now = await databaseNow(db);
      if (input.effective_from > localDate(now, deps.timeZone)) {
        return {
          ok: false,
          error: { code: "invalid_request", message: "effective_from cannot be after today." },
        };
      }
      const outcome = await runOperation<Goals>(db, scope, {
        kind: "set_goal",
        idempotencyKey: input.idempotency_key,
        request: input,
        now,
        mutate: async ({ tx, data }) => {
          await data.goals.upsert({
            effectiveFrom: input.effective_from,
            energyKcal: input.energy_kcal,
            proteinG: input.protein_g,
            carbohydrateG: input.carbohydrate_g,
            fatG: input.fat_g,
          });
          return { status: "applied", affected: [], result: await read(tx) };
        },
      });
      if (!outcome.ok) {
        return { ok: false, error: { ...outcome.error } };
      }
      return { ok: true, value: outcome.value.result };
    },
  };
}

export type GoalService = ReturnType<typeof goalService>;

export function toRow(row: GoalRecord): GoalRow {
  return {
    effective_from: row.effectiveFrom,
    energy_kcal: row.energyKcal,
    protein_g: row.proteinG,
    carbohydrate_g: row.carbohydrateG,
    fat_g: row.fatG,
  };
}

export function toShared(row: GoalRow): Goal {
  return row;
}

export function goalValues(goal: Goal | null): GoalValues | null {
  return goal ? (Object.fromEntries(GOAL_KEYS.map((key) => [key, goal[key]])) as GoalValues) : null;
}
