CREATE TABLE "health_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"token_digest" text NOT NULL,
	"label" text NOT NULL,
	"start_date" date NOT NULL,
	"auth_epoch" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "health_tokens_token_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "health_tokens_token_digest_check" CHECK ("health_tokens"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "health_tokens_label_check" CHECK (length("health_tokens"."label") between 1 and 100 and "health_tokens"."label" = btrim("health_tokens"."label"))
);
--> statement-breakpoint
ALTER TABLE "day_records" ADD COLUMN "health_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "day_records" ADD COLUMN "health_totals" jsonb;--> statement-breakpoint
ALTER TABLE "day_records" ADD COLUMN "health_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "health_tokens" ADD CONSTRAINT "health_tokens_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "health_tokens_user_id_idx" ON "health_tokens" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "day_records" ADD CONSTRAINT "day_records_health_check" CHECK (("day_records"."health_claimed_at" is null) = ("day_records"."health_totals" is null) and ("day_records"."health_claimed_at" is null) = ("day_records"."health_at" is null));--> statement-breakpoint
ALTER TABLE "day_records" ADD CONSTRAINT "day_records_health_totals_check" CHECK ("day_records"."health_totals" is null or (jsonb_typeof("day_records"."health_totals") = 'object' and "day_records"."health_totals" ?& array['energy_kcal', 'protein_g', 'carbohydrate_g', 'fat_g'] and "day_records"."health_totals" - array['energy_kcal', 'protein_g', 'carbohydrate_g', 'fat_g'] = '{}'::jsonb and (jsonb_typeof("day_records"."health_totals" -> 'energy_kcal') = 'null' or (jsonb_typeof("day_records"."health_totals" -> 'energy_kcal') = 'number' and ("day_records"."health_totals" ->> 'energy_kcal')::numeric >= 0)) and (jsonb_typeof("day_records"."health_totals" -> 'protein_g') = 'null' or (jsonb_typeof("day_records"."health_totals" -> 'protein_g') = 'number' and ("day_records"."health_totals" ->> 'protein_g')::numeric >= 0)) and (jsonb_typeof("day_records"."health_totals" -> 'carbohydrate_g') = 'null' or (jsonb_typeof("day_records"."health_totals" -> 'carbohydrate_g') = 'number' and ("day_records"."health_totals" ->> 'carbohydrate_g')::numeric >= 0)) and (jsonb_typeof("day_records"."health_totals" -> 'fat_g') = 'null' or (jsonb_typeof("day_records"."health_totals" -> 'fat_g') = 'number' and ("day_records"."health_totals" ->> 'fat_g')::numeric >= 0))));