CREATE TABLE "oauth_consent_requests" (
	"sig_hash" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "oauth_consent_requests_created_at_idx" ON "oauth_consent_requests" USING btree ("created_at");