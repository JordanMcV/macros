-- After any restore (SDD 15): nothing authenticated against the old database may be used against
-- the restored one. Users sign in again and reconnect their apps. Run in one transaction.
BEGIN;
-- Moves every user's auth epoch, so a restored session, grant, device link, or step-up challenge is
-- refused even if a row below were missed.
UPDATE user_profiles SET auth_epoch = auth_epoch + 1;
DELETE FROM session;
UPDATE oauth_grants SET revoked_at = now(), revoked_reason = 'restore' WHERE revoked_at IS NULL;
-- Apple Health export tokens (SDD 12.3). A new token starts at its creation date, so days that were
-- sent after the backup are never sent twice. A dump from before migration 0019 has no such table.
DO $$ BEGIN IF to_regclass('public.health_tokens') IS NOT NULL THEN UPDATE health_tokens SET revoked_at = now() WHERE revoked_at IS NULL; END IF; END $$;
-- iPhone app tokens and their open link codes. A dump from before migration 0022 has no such tables.
DO $$ BEGIN IF to_regclass('public.app_tokens') IS NOT NULL THEN UPDATE app_tokens SET revoked_at = now() WHERE revoked_at IS NULL; UPDATE app_link_codes SET consumed_at = now() WHERE consumed_at IS NULL; END IF; END $$;
DELETE FROM oauth_refresh_token;
DELETE FROM oauth_access_token;
DELETE FROM oauth_consent;
DELETE FROM oauth_consent_requests;
DELETE FROM step_up_challenges;
-- Pending authorization codes and passkey challenges.
DELETE FROM verification;
-- Open invite, device, and recovery links issued before the backup.
UPDATE account_links SET expires_at = now() WHERE consumed_at IS NULL AND expires_at > now();
COMMIT;
