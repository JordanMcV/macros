-- Mirrors revocations that start inside Better Auth (reuse after the window, code replay,
-- /oauth2/revoke, back-channel logout) into oauth_grants. Rotation sets revoked and rotated_at
-- together, so the WHEN clause skips it.
CREATE FUNCTION revoke_grant_for_refresh_row() RETURNS trigger AS $$
BEGIN
  UPDATE oauth_grants SET revoked_at = now(), revoked_reason = TG_OP
  WHERE authorization_code_id = OLD.authorization_code_id AND revoked_at IS NULL;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER oauth_refresh_deleted AFTER DELETE ON oauth_refresh_token
  FOR EACH ROW EXECUTE FUNCTION revoke_grant_for_refresh_row();
--> statement-breakpoint
CREATE TRIGGER oauth_refresh_revoked AFTER UPDATE OF revoked ON oauth_refresh_token
  FOR EACH ROW
  WHEN (OLD.revoked IS NULL AND NEW.revoked IS NOT NULL AND NEW.rotated_at IS NULL)
  EXECUTE FUNCTION revoke_grant_for_refresh_row();
