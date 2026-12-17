# Apple Health export with a Shortcut

An Apple Shortcut on a person's iPhone writes the energy and macro totals of each finished day to
Apple Health. Data goes into Health only. Nothing comes back, and exercise is not sent.

Use this only on an iPhone without the macros app. The app writes each diary entry to Health
itself, and reads activity from it. An iPhone that uses both gets every day in Health twice.

The commands use the `mc` function from [setup.md](setup.md), step 5.

The shortcut calls `POST /api/health-export/claim` with a Health export token. Each call claims at
most one day: the oldest ready day. A day is ready when all of these are true:

- It is on or after the token's start date.
- It is before today in the profile time zone.
- No claim has handed it out yet.
- It is completed ("Complete diary"), or it is at least 2 days old and has at least one entry.

A completed day with no entries sends zeros. A day with no entries and no completion is never sent.

The server knows that it handed a day to the shortcut. It does not know whether Health stored the
samples. The day view shows "Sent to the Health shortcut" for a claimed day, and "Changed since
then" when the day's values changed after the claim.

Before you rely on the export, do the checks in "Checks on each iPhone" below. They are not yet
confirmed for every iOS version.

## Network

The URL is `https://macros.example.ts.net/api/health-export/claim`, with your own host name. Unless
Funnel is on, the iPhone reaches it only while Tailscale is connected. If the automation runs while Tailscale is off, the request fails before it reaches the
server, and no day changes.

## Create a token

Create each person's token on the host. macros has no web page for tokens.

1. Create the token. Give it a label that names the iPhone:

   ```sh
   mc exec server macros health-token create Sam "Sam's iPhone"
   ```

   The user is a user id or a display name, as for `macros user`. The token starts at today in the
   user's time zone. Add a start date (`YYYY-MM-DD`) after the label only for days that are not in
   Health yet: the shortcut sends every ready day from the start date on.
2. Copy the token from the output. macros shows it only once. Put it into the shortcut in the next
   step, then clear the terminal.

Each person uses their own token on their own iPhone. A user can have at most 3 live tokens. Revoke
a token when you replace or lose the iPhone:

```sh
mc exec server macros health-token list Sam
mc exec server macros health-token revoke Sam <token id>
```

The audit log records host-created and host-revoked tokens with `via: host`.

## Build the setup test shortcut

The setup test reads a fixed day and writes nothing to Health. It checks the request, the JSON
parsing, and the date of `at`. It checks positive values only (1, 2, 3, and 4). It does not check
null or zero values: do the checks in "Checks on each iPhone" before the first real claim.

In the Shortcuts app, create a shortcut named "macros Health test" with these actions, in this
order. "Rename the output" means: tap the action's output variable and rename it.

1. **Text**. Content: the token. Rename the output to `Token`.
2. **Get Contents of URL**.
   - URL: `https://macros.example.ts.net/api/health-export/claim`.
   - Method: POST.
   - Headers: key `Authorization`, value the text `Bearer ` (with the space) followed by the
     `Token` variable. Key `Content-Type`, value `application/json`.
   - Request Body: JSON, with one field: key `test`, type Boolean, value True.
   - Rename the output to `Response`.
3. **Get Dictionary Value**. Get: Value. Key: `day`. Dictionary: `Response`. Rename the output to
   `Day`.
4. **Get Dictionary Value**. Key: `at`. Dictionary: `Day`. Rename the output to `At`.
5. **Get Dates from Input**. Input: `At`. Rename the output to `Sample date`.
6. **Get Dictionary Value**. Key: `energy_kcal`. Dictionary: `Day`. Rename the output to `Energy`.
7. **Get Dictionary Value**. Key: `protein_g`. Dictionary: `Day`. Rename the output to `Protein`.
8. **Get Dictionary Value**. Key: `carbohydrate_g`. Dictionary: `Day`. Rename the output to
   `Carbohydrates`.
9. **Get Dictionary Value**. Key: `fat_g`. Dictionary: `Day`. Rename the output to `Fat`.
10. **Show Result**. Text: `Energy`, `Protein`, `Carbohydrates`, `Fat`, and `Sample date`, one per
    line.

Run it. It must show 1, 2, 3, and 4, and today at 12:00.

The response is `{"day": {"date": "<today>", "at": "<today>T12:00:00+00:00", "energy_kcal": 1,
"protein_g": 2, "carbohydrate_g": 3, "fat_g": 4}}`. The offset in `at` is the offset of the profile
time zone on that date.

## Build the export shortcut

Create a shortcut named "macros Health export" with these actions, in this order. The shortcut
computes `Sample date` once per day, before the four samples, and every sample uses it.

1. **Text**. Content: the token. Rename the output to `Token`.
2. **Repeat**. Repeat 14 times. Actions 3 to 21 go inside it.
3. **Get Contents of URL**. The same settings as in the setup test, except the Request Body field
   `test`, which is False. Rename the output to `Response`.
4. **Get Dictionary Value**. Get: Value. Key: `day`. Dictionary: `Response`. Rename the output to
   `Day`.
5. **If**. Input: `Day`. Condition: does not have any value.
6. **Stop This Shortcut**. This ends the run when no day is ready (`{"day": null}`) or the request
   failed.
7. **End If**.
8. **Get Dictionary Value**. Key: `at`. Dictionary: `Day`. Rename the output to `At`.
9. **Get Dates from Input**. Input: `At`. Rename the output to `Sample date`.
10. **Get Dictionary Value**. Key: `energy_kcal`. Dictionary: `Day`. Rename the output to `Energy`.
11. **If**. Input: `Energy`. Condition: has any value.
12. **Log Health Sample**. Type: Dietary Energy. Value: `Energy`. Unit: kcal. Tap "Show More" and
    set Date to `Sample date`. Then **End If**.
13. **Get Dictionary Value**. Key: `protein_g`. Dictionary: `Day`. Rename the output to `Protein`.
14. **If**. Input: `Protein`. Condition: has any value.
15. **Log Health Sample**. Type: Protein. Value: `Protein`. Unit: g. Date: `Sample date`. Then
    **End If**.
16. **Get Dictionary Value**. Key: `carbohydrate_g`. Dictionary: `Day`. Rename the output to
    `Carbohydrates`.
17. **If**. Input: `Carbohydrates`. Condition: has any value.
18. **Log Health Sample**. Type: Carbohydrates. Value: `Carbohydrates`. Unit: g. Date:
    `Sample date`. Then **End If**.
19. **Get Dictionary Value**. Key: `fat_g`. Dictionary: `Day`. Rename the output to `Fat`.
20. **If**. Input: `Fat`. Condition: has any value.
21. **Log Health Sample**. Type: Total Fat. Value: `Fat`. Unit: g. Date: `Sample date`. Then
    **End If**.
22. **End Repeat**.

Rules for the actions:

- Bind every Value field to its own variable. A Value left empty or bound to the wrong variable
  writes the wrong number.
- Bind every Date field to `Sample date`. A Date left empty defaults to now, and the sample goes on
  the wrong day. If the action also shows an End Date, set it to `Sample date` too.
- Keep the `test` field in the Request Body. A body of `{"test": false}` claims a real day, as `{}`
  does. Without a field, Shortcuts can send an empty body, and the server refuses a body that is not
  JSON.
- A null value means that no entry of the day knows the nutrient. The "If" action skips that
  sample. A value of 0 is a real zero, and the shortcut writes it.

Run the shortcut once by hand. iOS asks for permission to write the four Health types. Allow all
four.

## Set up the automation

1. In the Shortcuts app, open Automation, and add a personal automation.
2. Choose "Time of Day". Set 09:00, Daily.
3. Choose "Run Immediately". Turn off "Notify When Run" if you do not want a notification.
4. Select "macros Health export".

Use one automation on each iPhone. Do not run two copies of the shortcut at the same time with the
same token. The server never hands one day out twice, but the two runs then split the days between
them.

## When a day did not arrive in Health

A day can be partly written. For example, the shortcut writes energy and protein, and then iOS stops
it. The server cannot see what Health holds, so you must clean up Health first. Do the steps in this
order:

1. In macros, open the day. Check that the day view offers "Send to Apple Health again". It offers
   it only when a live token covers the day: the token's start date is on or before the day. If it
   does not, stop here and do not delete anything in Health. Without a covering token, the day is
   never sent again, and the server refuses "Send again" with `409 no_covering_token`. To cover the
   day, create a token with a start date on that day, and put it in the shortcut. Do this only if
   no database restore happened since the day was sent: after a restore, the earlier start date
   can send other days twice.
2. In the Health app, open Browse, Nutrition, and then Dietary Energy. Tap "Show All Data". Delete
   every sample from "Shortcuts" on that date.
3. Do the same for Protein, Carbohydrates, and Total Fat.
4. In macros, choose "Send to Apple Health again". This clears the claim of that day.
5. Run "macros Health export" by hand, or wait for the automation.

If you skip steps 2 and 3, Health shows the samples of that day twice.

"Changed since then" in the day view means that you changed the day after the claim, for example
after you completed the day early. Do the same steps to send the new values.

## Errors

- `401 invalid_token`: the token is revoked, or it ended at a recovery, a suspension, or a database
  restore. Re-enabling an account does not bring a token back. Create a new token and paste it into
  the shortcut. The new token starts today, so it does not send old days again.
- `429 rate_limited`: too many requests. Wait for the time in the `Retry-After` header. Ten requests
  without a live token in a minute from one IP address get 429 for the rest of that minute. A live
  token is not affected by that limit. It can make 60 accepted requests in an hour.
- `400`: the body is not JSON, or it has a field other than `test`.

## After a database restore

`deploy/restore/revoke-restored-auth.sql` revokes every Health export token. Create a new token for
each person with `macros health-token create`, and paste it into their shortcut. Days that were
sent after the backup look unsent in the restored database, but the new token starts at today, so
the shortcut does not send them again.

## Checks on each iPhone

The setup test checks positive values only. Do these checks on each iPhone before the first real
claim.

Checks 1 to 3 use a copy of the export shortcut that reads a fixed response instead of the server:

1. Duplicate "macros Health export" as "macros Health check". Delete its **Text** and **Get Contents
   of URL** actions. In their place, add a **Text** action with this content, then a **Get
   Dictionary from Input** action on it, and rename that output to `Response`:

   ```
   {"day": {"date": "2026-01-01", "at": "2026-01-01T12:00:00+00:00", "energy_kcal": 0, "protein_g": null, "carbohydrate_g": 7.5, "fat_g": null}}
   ```

   Replace the **Repeat** with its contents, so the shortcut runs once.
2. Run it. Health must get exactly two samples on 1 January 2026 at 12:00: Dietary Energy 0 kcal
   and Carbohydrates 7.5 g. Protein and Total Fat get no sample: the "If" actions skip null values.
   If Health refuses a 0 sample, or a null value writes a sample, stop and do not use the export.
3. Check that 7.5 arrives as 7.5 with the iPhone's region settings. Then delete the two samples in
   the Health app, and delete the shortcut.

Checks 4 and 5 need real claims:

4. Each sample is on the right day in Health, at 12:00. Check one day before and one day after a
   change to or from summer time.
5. Check how Health shows a sample's day after you travel to another time zone. The server keeps
   noon in the profile time zone.
