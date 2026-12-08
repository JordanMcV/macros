# iOS contract fixtures

These JSON files are real responses from the server's routes. The server test
`server/test/ios-fixtures.integration.test.ts` produces them: it signs a user in, links the app with
PKCE, logs a day and runs every other diary write through an app token, and saves each response. The Swift tests decode every file, so
a change to a response shape breaks the app's tests, not the app.

Each normal test run checks the responses against the web contract schemas but does not write files.

## Regenerate

Run from the repository root. Docker must run (the test uses Postgres in Testcontainers).

```sh
IOS_FIXTURES=write corepack pnpm vitest run --project server server/test/ios-fixtures.integration.test.ts
```

Without Docker, add `TEST_DB=pglite`. Commit the changed files with the server change that caused
them. Ids, tokens, and times change on every run; the shapes do not.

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
| `error-version-conflict.json` | `POST /api/diary/update-entry` with a stale version (409) |
| `error-invalid-code.json` | `POST /api/app/token` with a used code (400) |
| `error-forbidden-for-app-token.json` | An account route with an app token (403) |
| `error-unauthenticated.json` | A revoked app token (401) |

The day read also carries `health`, the web's Apple Health export status. The app can ignore it.
