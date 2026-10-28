ALTER TABLE "account_links" DROP CONSTRAINT "account_links_kind_check";--> statement-breakpoint
ALTER TABLE "account_links" DROP CONSTRAINT "account_links_target_check";--> statement-breakpoint
ALTER TABLE "account_links" ADD CONSTRAINT "account_links_kind_check" CHECK ("account_links"."kind" in ('bootstrap', 'invite', 'device', 'recovery'));--> statement-breakpoint
ALTER TABLE "account_links" ADD CONSTRAINT "account_links_target_check" CHECK (("account_links"."kind" in ('bootstrap', 'invite')) = ("account_links"."target_user_id" is null));