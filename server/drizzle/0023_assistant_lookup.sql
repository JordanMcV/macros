CREATE TABLE "assistant_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"proposal" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"result" jsonb
);
--> statement-breakpoint
ALTER TABLE "foods" ADD COLUMN "source_url" text;--> statement-breakpoint
ALTER TABLE "assistant_proposals" ADD CONSTRAINT "assistant_proposals_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_proposals_user_id_idx" ON "assistant_proposals" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "foods" ADD CONSTRAINT "foods_source_url_check" CHECK ("foods"."source_url" is null or ("foods"."kind" = 'custom' and length("foods"."source_url") <= 2000 and "foods"."source_url" ~ '^https?://'));