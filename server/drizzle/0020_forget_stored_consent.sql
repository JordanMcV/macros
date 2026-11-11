-- Better Auth skipped the consent page while a stored consent row existed. forgetConsent now deletes
-- the row after each approval; this deletes the rows stored before that change.
DELETE FROM "oauth_consent";
