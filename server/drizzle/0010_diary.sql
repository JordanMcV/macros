CREATE TABLE "day_records" (
	"user_id" text NOT NULL,
	"local_date" date NOT NULL,
	"water_ml" double precision,
	"exercise_kcal" double precision,
	"notes" text,
	"completed_at" timestamp with time zone,
	"edited_after_completion" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "day_records_pkey" PRIMARY KEY("user_id","local_date"),
	CONSTRAINT "day_records_water_ml_check" CHECK ("day_records"."water_ml" >= 0 and "day_records"."water_ml" < 'Infinity'),
	CONSTRAINT "day_records_exercise_kcal_check" CHECK ("day_records"."exercise_kcal" >= 0 and "day_records"."exercise_kcal" < 'Infinity'),
	CONSTRAINT "day_records_notes_check" CHECK (length("day_records"."notes") <= 2000)
);
--> statement-breakpoint
CREATE TABLE "diary_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"local_date" date NOT NULL,
	"meal" text NOT NULL,
	"food_id" uuid,
	"serving_id" uuid,
	"quantity" double precision,
	"quantity_unit" text,
	"amount" double precision,
	"energy_kcal" double precision,
	"energy_kj" double precision,
	"fat_g" double precision,
	"saturates_g" double precision,
	"carbohydrate_g" double precision,
	"sugars_g" double precision,
	"fibre_g" double precision,
	"protein_g" double precision,
	"salt_g" double precision,
	"basis_snapshot" jsonb,
	"food_label" text NOT NULL,
	"serving_label" text,
	"source_revision" text,
	"normaliser_version" integer,
	"client" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_time_zone" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "diary_entries_meal_check" CHECK ("diary_entries"."meal" in ('breakfast', 'lunch', 'dinner', 'snacks')),
	CONSTRAINT "diary_entries_quantity_unit_check" CHECK ("diary_entries"."quantity_unit" in ('g', 'ml', 'serving')),
	CONSTRAINT "diary_entries_food_shape_check" CHECK (("diary_entries"."food_id" is null) = ("diary_entries"."quantity" is null) and ("diary_entries"."food_id" is null) = ("diary_entries"."quantity_unit" is null) and ("diary_entries"."food_id" is null) = ("diary_entries"."amount" is null) and ("diary_entries"."food_id" is null) = ("diary_entries"."basis_snapshot" is null)),
	CONSTRAINT "diary_entries_serving_check" CHECK (("diary_entries"."serving_id" is not null) = ("diary_entries"."quantity_unit" is not distinct from 'serving') and ("diary_entries"."serving_id" is null or "diary_entries"."food_id" is not null)),
	CONSTRAINT "diary_entries_quantity_check" CHECK ("diary_entries"."quantity" is null or ("diary_entries"."quantity" > 0 and "diary_entries"."quantity" <= case when "diary_entries"."quantity_unit" = 'serving' then 50 else 5000 end)),
	CONSTRAINT "diary_entries_amount_check" CHECK ("diary_entries"."amount" > 0 and "diary_entries"."amount" < 'Infinity'),
	CONSTRAINT "diary_entries_version_check" CHECK ("diary_entries"."version" > 0),
	CONSTRAINT "diary_entries_food_label_check" CHECK (length("diary_entries"."food_label") between 1 and 200),
	CONSTRAINT "diary_entries_serving_label_check" CHECK (length("diary_entries"."serving_label") <= 100),
	CONSTRAINT "diary_entries_client_check" CHECK (length("diary_entries"."client") between 1 and 100),
	CONSTRAINT "diary_entries_energy_kcal_check" CHECK ("diary_entries"."energy_kcal" >= 0 and "diary_entries"."energy_kcal" < 'Infinity'),
	CONSTRAINT "diary_entries_energy_kj_check" CHECK ("diary_entries"."energy_kj" >= 0 and "diary_entries"."energy_kj" < 'Infinity'),
	CONSTRAINT "diary_entries_fat_g_check" CHECK ("diary_entries"."fat_g" >= 0 and "diary_entries"."fat_g" < 'Infinity'),
	CONSTRAINT "diary_entries_saturates_g_check" CHECK ("diary_entries"."saturates_g" >= 0 and "diary_entries"."saturates_g" < 'Infinity'),
	CONSTRAINT "diary_entries_carbohydrate_g_check" CHECK ("diary_entries"."carbohydrate_g" >= 0 and "diary_entries"."carbohydrate_g" < 'Infinity'),
	CONSTRAINT "diary_entries_sugars_g_check" CHECK ("diary_entries"."sugars_g" >= 0 and "diary_entries"."sugars_g" < 'Infinity'),
	CONSTRAINT "diary_entries_fibre_g_check" CHECK ("diary_entries"."fibre_g" >= 0 and "diary_entries"."fibre_g" < 'Infinity'),
	CONSTRAINT "diary_entries_protein_g_check" CHECK ("diary_entries"."protein_g" >= 0 and "diary_entries"."protein_g" < 'Infinity'),
	CONSTRAINT "diary_entries_salt_g_check" CHECK ("diary_entries"."salt_g" >= 0 and "diary_entries"."salt_g" < 'Infinity')
);
--> statement-breakpoint
CREATE TABLE "food_servings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"food_id" uuid NOT NULL,
	"source_key" text,
	"label" text NOT NULL,
	"amount" double precision NOT NULL,
	"unit" text NOT NULL,
	"grams" double precision,
	"ml" double precision,
	"revision" integer DEFAULT 1 NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "food_servings_id_food_id_unique" UNIQUE("id","food_id"),
	CONSTRAINT "food_servings_unit_check" CHECK ("food_servings"."unit" in ('g', 'ml', 'item')),
	CONSTRAINT "food_servings_amount_check" CHECK ("food_servings"."amount" > 0 and "food_servings"."amount" < 'Infinity'),
	CONSTRAINT "food_servings_grams_check" CHECK ("food_servings"."grams" > 0 and "food_servings"."grams" < 'Infinity'),
	CONSTRAINT "food_servings_ml_check" CHECK ("food_servings"."ml" > 0 and "food_servings"."ml" < 'Infinity'),
	CONSTRAINT "food_servings_size_check" CHECK ("food_servings"."grams" is not null or "food_servings"."ml" is not null),
	CONSTRAINT "food_servings_label_check" CHECK (length("food_servings"."label") between 1 and 100),
	CONSTRAINT "food_servings_revision_check" CHECK ("food_servings"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "foods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"source_id" text,
	"source_revision" text,
	"normaliser_version" integer,
	"barcode" text,
	"name" text NOT NULL,
	"brand" text,
	"basis" text NOT NULL,
	"energy_kcal" double precision,
	"energy_kj" double precision,
	"fat_g" double precision,
	"saturates_g" double precision,
	"carbohydrate_g" double precision,
	"sugars_g" double precision,
	"fibre_g" double precision,
	"protein_g" double precision,
	"salt_g" double precision,
	"nutrient_meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"preparation" text DEFAULT 'as_sold' NOT NULL,
	"in_scope" boolean DEFAULT true NOT NULL,
	"retired_at" timestamp with time zone,
	"owner_user_id" text,
	"visibility" text NOT NULL,
	"search_text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "foods_kind_check" CHECK ("foods"."kind" in ('synced', 'custom')),
	CONSTRAINT "foods_basis_check" CHECK ("foods"."basis" in ('mass', 'volume')),
	CONSTRAINT "foods_preparation_check" CHECK ("foods"."preparation" in ('as_sold', 'prepared')),
	CONSTRAINT "foods_visibility_check" CHECK ("foods"."visibility" in ('public', 'private')),
	CONSTRAINT "foods_synced_check" CHECK ("foods"."kind" <> 'synced' or ("foods"."source" in ('off', 'cofid') and "foods"."source_id" is not null and "foods"."source_revision" is not null and "foods"."normaliser_version" is not null and "foods"."owner_user_id" is null and "foods"."visibility" = 'public')),
	CONSTRAINT "foods_custom_check" CHECK ("foods"."kind" <> 'custom' or ("foods"."source" = 'custom' and "foods"."owner_user_id" is not null and "foods"."visibility" = 'private')),
	CONSTRAINT "foods_barcode_check" CHECK ("foods"."barcode" ~ '^[0-9]{1,24}$'),
	CONSTRAINT "foods_name_check" CHECK (length("foods"."name") between 1 and 200),
	CONSTRAINT "foods_energy_kcal_check" CHECK ("foods"."energy_kcal" >= 0 and "foods"."energy_kcal" < 'Infinity'),
	CONSTRAINT "foods_energy_kj_check" CHECK ("foods"."energy_kj" >= 0 and "foods"."energy_kj" < 'Infinity'),
	CONSTRAINT "foods_fat_g_check" CHECK ("foods"."fat_g" >= 0 and "foods"."fat_g" < 'Infinity'),
	CONSTRAINT "foods_saturates_g_check" CHECK ("foods"."saturates_g" >= 0 and "foods"."saturates_g" < 'Infinity'),
	CONSTRAINT "foods_carbohydrate_g_check" CHECK ("foods"."carbohydrate_g" >= 0 and "foods"."carbohydrate_g" < 'Infinity'),
	CONSTRAINT "foods_sugars_g_check" CHECK ("foods"."sugars_g" >= 0 and "foods"."sugars_g" < 'Infinity'),
	CONSTRAINT "foods_fibre_g_check" CHECK ("foods"."fibre_g" >= 0 and "foods"."fibre_g" < 'Infinity'),
	CONSTRAINT "foods_protein_g_check" CHECK ("foods"."protein_g" >= 0 and "foods"."protein_g" < 'Infinity'),
	CONSTRAINT "foods_salt_g_check" CHECK ("foods"."salt_g" >= 0 and "foods"."salt_g" < 'Infinity')
);
--> statement-breakpoint
CREATE TABLE "goals" (
	"user_id" text NOT NULL,
	"effective_from" date NOT NULL,
	"energy_kcal" double precision,
	"protein_g" double precision,
	"carbohydrate_g" double precision,
	"fat_g" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goals_pkey" PRIMARY KEY("user_id","effective_from"),
	CONSTRAINT "goals_energy_kcal_check" CHECK ("goals"."energy_kcal" >= 0 and "goals"."energy_kcal" < 'Infinity'),
	CONSTRAINT "goals_protein_g_check" CHECK ("goals"."protein_g" >= 0 and "goals"."protein_g" < 'Infinity'),
	CONSTRAINT "goals_carbohydrate_g_check" CHECK ("goals"."carbohydrate_g" >= 0 and "goals"."carbohydrate_g" < 'Infinity'),
	CONSTRAINT "goals_fat_g_check" CHECK ("goals"."fat_g" >= 0 and "goals"."fat_g" < 'Infinity')
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"grant_id" uuid,
	"client" text NOT NULL,
	"kind" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"resolved_date" date,
	"resolved_time_zone" text,
	"status" text NOT NULL,
	"affected" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"before_images" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_by" uuid,
	CONSTRAINT "operations_user_client_key_unique" UNIQUE("user_id","client","idempotency_key"),
	CONSTRAINT "operations_kind_check" CHECK ("operations"."kind" in ('log_foods', 'quick_add', 'create_food', 'update_entry', 'delete_entries', 'copy_meal', 'set_day', 'undo')),
	CONSTRAINT "operations_status_check" CHECK ("operations"."status" in ('applied', 'rejected')),
	CONSTRAINT "operations_idempotency_key_check" CHECK (length("operations"."idempotency_key") between 8 and 128)
);
--> statement-breakpoint
ALTER TABLE "day_records" ADD CONSTRAINT "day_records_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "diary_entries" ADD CONSTRAINT "diary_entries_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "diary_entries" ADD CONSTRAINT "diary_entries_food_id_foods_id_fk" FOREIGN KEY ("food_id") REFERENCES "public"."foods"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "diary_entries" ADD CONSTRAINT "diary_entries_serving_food_fk" FOREIGN KEY ("serving_id","food_id") REFERENCES "public"."food_servings"("id","food_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "food_servings" ADD CONSTRAINT "food_servings_food_id_foods_id_fk" FOREIGN KEY ("food_id") REFERENCES "public"."foods"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "foods" ADD CONSTRAINT "foods_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goals" ADD CONSTRAINT "goals_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "diary_entries_user_id_local_date_idx" ON "diary_entries" USING btree ("user_id","local_date") WHERE "diary_entries"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "diary_entries_user_id_food_id_idx" ON "diary_entries" USING btree ("user_id","food_id");--> statement-breakpoint
CREATE UNIQUE INDEX "food_servings_food_id_source_key_unique" ON "food_servings" USING btree ("food_id","source_key") WHERE "food_servings"."retired_at" is null and "food_servings"."source_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "foods_source_source_id_unique" ON "foods" USING btree ("source","source_id") WHERE "foods"."kind" = 'synced';--> statement-breakpoint
CREATE INDEX "foods_search_text_trgm_idx" ON "foods" USING gin ("search_text" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "foods_barcode_idx" ON "foods" USING btree ("barcode");--> statement-breakpoint
CREATE INDEX "foods_owner_user_id_idx" ON "foods" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "operations_user_id_created_at_idx" ON "operations" USING btree ("user_id","created_at");