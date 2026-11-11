-- The sign-in options request deletes expired verification rows on each call (auth.ts).
CREATE INDEX "verification_expires_at_idx" ON "verification" USING btree ("expires_at");
