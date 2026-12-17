-- Restore-test checks (docs/restore-test.md). One line per check: name|ok|detail, ok as true or false.
-- Food checks for later milestones live in restore-test.sh, which runs them once their tables exist.
WITH checks(name, ok, detail) AS (
  SELECT 'users present', count(*) > 0, count(*)::text || ' profiles' FROM user_profiles
  UNION ALL
  SELECT 'a user exists', count(*) > 0, count(*)::text || ' users' FROM user_profiles
  UNION ALL
  SELECT 'every user has a passkey', count(*) = 0, count(*)::text || ' without one'
    FROM user_profiles p WHERE NOT EXISTS (SELECT 1 FROM passkey k WHERE k.user_id = p.user_id)
  UNION ALL
  SELECT 'every profile has an auth user', count(*) = 0, count(*)::text || ' orphans'
    FROM user_profiles p WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = p.user_id)
  UNION ALL
  -- Better Auth creates the keys when the first OAuth client connects, so an installation that
  -- never had a client has none. Grants without keys mean that the keys were lost.
  SELECT 'JWKS signing keys present for the OAuth grants',
    count(*) > 0 OR NOT EXISTS (SELECT 1 FROM oauth_grants), count(*)::text || ' keys' FROM jwks
  UNION ALL
  SELECT 'audit trail present', count(*) > 0, count(*)::text || ' events' FROM audit_events
)
SELECT name || '|' || ok || '|' || detail FROM checks;
