-- Written to run on a populated database: columns are added nullable, backfilled, then tightened.
ALTER TABLE "user_profiles" ADD COLUMN "auth_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "account_links" ADD COLUMN "auth_epoch" bigint;--> statement-breakpoint
-- Existing grants take their owner's current epoch, so connected apps keep working. A grant whose
-- user has no profile cannot be checked, so it is revoked.
ALTER TABLE "oauth_grants" ADD COLUMN "auth_epoch" bigint;--> statement-breakpoint
UPDATE "oauth_grants" g SET "auth_epoch" = p."auth_epoch" FROM "user_profiles" p WHERE p."user_id" = g."user_id";--> statement-breakpoint
UPDATE "oauth_grants" SET "auth_epoch" = 0, "revoked_at" = coalesce("revoked_at", now()), "revoked_reason" = coalesce("revoked_reason", 'migration') WHERE "auth_epoch" IS NULL;--> statement-breakpoint
ALTER TABLE "oauth_grants" ALTER COLUMN "auth_epoch" SET NOT NULL;--> statement-breakpoint
-- Step-up challenges live two minutes; dropping the open ones fails closed and costs one retry.
ALTER TABLE "step_up_challenges" ADD COLUMN "auth_epoch" bigint;--> statement-breakpoint
DELETE FROM "step_up_challenges";--> statement-breakpoint
ALTER TABLE "step_up_challenges" ALTER COLUMN "auth_epoch" SET NOT NULL;--> statement-breakpoint
-- Existing sessions take their user's current epoch, so nobody is signed out by the upgrade.
ALTER TABLE "session" ADD COLUMN "auth_epoch" integer;--> statement-breakpoint
UPDATE "session" s SET "auth_epoch" = p."auth_epoch" FROM "user_profiles" p WHERE p."user_id" = s."user_id";
