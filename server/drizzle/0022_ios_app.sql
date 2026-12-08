CREATE TABLE "app_link_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"code_digest" text NOT NULL,
	"challenge" text NOT NULL,
	"auth_epoch" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "app_link_codes_code_digest_unique" UNIQUE("code_digest"),
	CONSTRAINT "app_link_codes_code_digest_check" CHECK ("app_link_codes"."code_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "app_link_codes_challenge_check" CHECK ("app_link_codes"."challenge" ~ '^[A-Za-z0-9_-]{43}$')
);
--> statement-breakpoint
CREATE TABLE "app_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"token_digest" text NOT NULL,
	"device_name" text NOT NULL,
	"auth_epoch" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "app_tokens_token_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "app_tokens_token_digest_check" CHECK ("app_tokens"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "app_tokens_device_name_check" CHECK (length("app_tokens"."device_name") between 1 and 100 and "app_tokens"."device_name" = btrim("app_tokens"."device_name"))
);
--> statement-breakpoint
CREATE TABLE "health_day_metrics" (
	"user_id" text NOT NULL,
	"local_date" date NOT NULL,
	"active_kcal" double precision,
	"basal_kcal" double precision,
	"steps" double precision,
	"weight_kg" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "health_day_metrics_pkey" PRIMARY KEY("user_id","local_date"),
	CONSTRAINT "health_day_metrics_active_kcal_check" CHECK ("health_day_metrics"."active_kcal" >= 0 and "health_day_metrics"."active_kcal" < 'Infinity'),
	CONSTRAINT "health_day_metrics_basal_kcal_check" CHECK ("health_day_metrics"."basal_kcal" >= 0 and "health_day_metrics"."basal_kcal" < 'Infinity'),
	CONSTRAINT "health_day_metrics_steps_check" CHECK ("health_day_metrics"."steps" >= 0 and "health_day_metrics"."steps" < 'Infinity'),
	CONSTRAINT "health_day_metrics_weight_kg_check" CHECK ("health_day_metrics"."weight_kg" >= 0 and "health_day_metrics"."weight_kg" < 'Infinity')
);
--> statement-breakpoint
ALTER TABLE "app_link_codes" ADD CONSTRAINT "app_link_codes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_tokens" ADD CONSTRAINT "app_tokens_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_day_metrics" ADD CONSTRAINT "health_day_metrics_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_link_codes_user_id_idx" ON "app_link_codes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "app_tokens_user_id_idx" ON "app_tokens" USING btree ("user_id");