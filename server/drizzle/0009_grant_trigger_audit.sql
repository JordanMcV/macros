-- Every grant the trigger revokes gets an audit event, so revocations that start inside Better Auth
-- (/oauth2/revoke, refresh reuse, code replay) leave the same trail as the app's own.
CREATE OR REPLACE FUNCTION revoke_grant_for_refresh_row() RETURNS trigger AS $$
BEGIN
  WITH revoked AS (
    UPDATE oauth_grants SET revoked_at = now(), revoked_reason = TG_OP
    WHERE authorization_code_id = OLD.authorization_code_id AND revoked_at IS NULL
    RETURNING id, user_id, client_id
  )
  INSERT INTO audit_events (user_id, kind, meta)
  SELECT user_id, 'oauth.grant_revoked',
    jsonb_build_object('grant_id', id, 'client', client_id, 'reason', lower(TG_OP), 'via', 'refresh_token_trigger')
  FROM revoked;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
