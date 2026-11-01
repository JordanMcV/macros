-- Lock operations before foods and food_servings, the order the diary writes take them, so this
-- migration cannot deadlock with a concurrent write.
LOCK TABLE "operations" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
CREATE TABLE "saved_meal_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"saved_meal_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"food_id" uuid NOT NULL,
	"serving_id" uuid,
	"quantity" double precision NOT NULL,
	"quantity_unit" text NOT NULL,
	"food_revision" text NOT NULL,
	CONSTRAINT "saved_meal_items_saved_meal_id_position_unique" UNIQUE("saved_meal_id","position"),
	CONSTRAINT "saved_meal_items_position_check" CHECK ("saved_meal_items"."position" >= 0 and "saved_meal_items"."position" < 20),
	CONSTRAINT "saved_meal_items_quantity_unit_check" CHECK ("saved_meal_items"."quantity_unit" in ('g', 'ml', 'serving')),
	CONSTRAINT "saved_meal_items_serving_check" CHECK (("saved_meal_items"."serving_id" is not null) = ("saved_meal_items"."quantity_unit" = 'serving')),
	CONSTRAINT "saved_meal_items_quantity_check" CHECK ("saved_meal_items"."quantity" > 0 and "saved_meal_items"."quantity" <= case when "saved_meal_items"."quantity_unit" = 'serving' then 50 else 5000 end),
	CONSTRAINT "saved_meal_items_food_revision_check" CHECK (length("saved_meal_items"."food_revision") between 1 and 64)
);
--> statement-breakpoint
CREATE TABLE "saved_meals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_meals_name_check" CHECK (length("saved_meals"."name") between 1 and 100 and "saved_meals"."name" = btrim("saved_meals"."name")),
	CONSTRAINT "saved_meals_version_check" CHECK ("saved_meals"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "saved_meal_items" ADD CONSTRAINT "saved_meal_items_saved_meal_id_saved_meals_id_fk" FOREIGN KEY ("saved_meal_id") REFERENCES "public"."saved_meals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_meal_items" ADD CONSTRAINT "saved_meal_items_food_id_foods_id_fk" FOREIGN KEY ("food_id") REFERENCES "public"."foods"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_meal_items" ADD CONSTRAINT "saved_meal_items_serving_food_fk" FOREIGN KEY ("serving_id","food_id") REFERENCES "public"."food_servings"("id","food_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_meals" ADD CONSTRAINT "saved_meals_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "saved_meals_user_id_name_unique" ON "saved_meals" USING btree ("user_id",lower("name")) WHERE "saved_meals"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "operations" DROP CONSTRAINT "operations_kind_check";--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_kind_check" CHECK ("operations"."kind" in ('log_foods', 'quick_add', 'create_food', 'update_entry', 'delete_entries', 'copy_meal', 'set_day', 'undo', 'set_goal', 'log_saved_meal', 'create_saved_meal'));