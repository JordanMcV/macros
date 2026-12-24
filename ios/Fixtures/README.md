# iOS contract fixtures

These JSON files are real responses from the server's routes. The server test
`server/test/ios-fixtures.integration.test.ts` produces them: it signs a user in, links the app with
PKCE, logs a day, runs every other diary write, and creates, edits and deletes a food and a saved meal, saves and takes a supplement, sets a
goal and reads reports, all through an app token. It saves each response. The Swift tests decode every file, so
a change to a response shape breaks the app's tests, not the app.

Each normal test run checks the responses against the web contract schemas but does not write files.

## Regenerate

Run from the repository root. Docker must run (the test uses Postgres in Testcontainers).

```sh
IOS_FIXTURES=write corepack pnpm vitest run --project server server/test/ios-fixtures.integration.test.ts
```

Without Docker, add `TEST_DB=pglite`. Commit the changed files with the server change that caused
them. Ids and times change on every run; the shapes do not. The saved app token is a fixed
placeholder, not the token that the server issued.

## Files

| File | Route |
|---|---|
| `app-token.json` | `POST /api/app/token` |
| `app-me.json` | `GET /api/app/me` |
| `day.json` | `GET /api/diary/days/:date`, with entries in all four meals (a quick add in snacks), water, and Health activity |
| `day-empty.json` | `GET /api/diary/days/:date` for a day with no data |
| `log-foods.json` | `POST /api/diary/log-foods` |
| `quick-add.json` | `POST /api/diary/quick-add` |
| `set-day.json` | `POST /api/diary/set-day` |
| `update-entry.json` | `POST /api/diary/update-entry` |
| `delete-entries.json` | `POST /api/diary/delete-entries` |
| `undo.json` | `POST /api/diary/undo`, undoing the delete |
| `copy-meal.json` | `POST /api/diary/copy-meal` |
| `log-saved-meal.json` | `POST /api/diary/log-saved-meal` |
| `foods-search.json` | `GET /api/foods/search?q=bread` |
| `foods-recent.json` | `GET /api/foods/recent` |
| `foods-frequent.json` | `GET /api/foods/frequent` |
| `foods-mine.json` | `GET /api/foods/mine` |
| `saved-meals.json` | `GET /api/saved-meals` |
| `saved-meal.json` | `GET /api/saved-meals/:id` |
| `changes.json` | `GET /api/diary/changes` without `since` |
| `food-create.json` | `POST /api/foods`, per 100 g with a serving and a barcode |
| `food-detail.json` | `GET /api/foods/:id`, the created food |
| `food-patch.json` | `PATCH /api/foods/:id`, with a new name and a resized serving |
| `food-delete.json` | `DELETE /api/foods/:id` |
| `saved-meal-create.json` | `POST /api/saved-meals` |
| `saved-meal-patch.json` | `PATCH /api/saved-meals/:id`, a rename with one item changed and one added |
| `saved-meal-delete.json` | `DELETE /api/saved-meals/:id` |
| `supplement-save.json` | `PUT /api/supplements/:id` |
| `supplement-day.json` | `POST /api/supplements/days/:date/take`, the same shape as `GET /api/supplements/days/:date` |
| `supplement-doses.json` | `GET /api/supplements/doses?dates=2026-11-02` |
| `goals.json` | `GET /api/goals` |
| `goal-impact.json` | `GET /api/goals/impact?effective_from=2026-11-01` |
| `goal-set.json` | `POST /api/goals`, backdated to 2026-11-01, so the goal changes inside each report period |
| `reports-7.json` | `GET /api/reports?from=2026-10-29&to=2026-11-04` (7 days) |
| `reports-30.json` | `GET /api/reports?from=2026-10-06&to=2026-11-04` (30 days) |
| `reports-90.json` | `GET /api/reports?from=2026-08-07&to=2026-11-04` (90 days) |
| `error-version-conflict.json` | `POST /api/diary/update-entry` with a stale version (409) |
| `error-saved-meal-version-conflict.json` | `PATCH /api/saved-meals/:id` with a stale version (409) |
| `error-invalid-code.json` | `POST /api/app/token` with a used code (400) |
| `error-forbidden-for-app-token.json` | An account route with an app token (403) |
| `error-unauthenticated.json` | A revoked app token (401) |

The reports route takes `from` and `to`; the web asks for the period that ends on the profile's
today. The fixtures use a fixed end so that the logged days fall inside each period. `goals.json` and
`goal-set.json` carry the real `today` of the run.

The day read also carries `health`, the web's Apple Health export status. The app can ignore it.
