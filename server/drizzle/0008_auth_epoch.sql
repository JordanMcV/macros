ALTER TABLE "account_links" ADD COLUMN "auth_epoch" bigint;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD COLUMN "auth_epoch" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "step_up_challenges" ADD COLUMN "auth_epoch" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "user_profiles" ADD COLUMN "auth_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "auth_epoch" integer;