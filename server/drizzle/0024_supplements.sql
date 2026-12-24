CREATE TABLE "supplement_doses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"supplement_id" uuid,
	"local_date" date NOT NULL,
	"taken_at" timestamp with time zone,
	"name" text NOT NULL,
	"form" text NOT NULL,
	"dose_count" integer NOT NULL,
	"nutrients" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplement_doses_supplement_id_local_date_unique" UNIQUE("supplement_id","local_date"),
	CONSTRAINT "supplement_doses_name_check" CHECK (length("supplement_doses"."name") between 1 and 100),
	CONSTRAINT "supplement_doses_form_check" CHECK ("supplement_doses"."form" in ('tablet', 'capsule', 'gummy', 'sachet', 'scoop', 'drop', 'spray', 'ml')),
	CONSTRAINT "supplement_doses_dose_count_check" CHECK ("supplement_doses"."dose_count" between 1 and 100),
	CONSTRAINT "supplement_doses_nutrients_check" CHECK (jsonb_typeof("supplement_doses"."nutrients") = 'array')
);
--> statement-breakpoint
CREATE TABLE "supplements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"brand" text,
	"form" text NOT NULL,
	"dose_count" integer NOT NULL,
	"every_day" boolean NOT NULL,
	"label_count" integer NOT NULL,
	"nutrients" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplements_name_check" CHECK (length("supplements"."name") between 1 and 100),
	CONSTRAINT "supplements_brand_check" CHECK (length("supplements"."brand") between 1 and 100),
	CONSTRAINT "supplements_form_check" CHECK ("supplements"."form" in ('tablet', 'capsule', 'gummy', 'sachet', 'scoop', 'drop', 'spray', 'ml')),
	CONSTRAINT "supplements_dose_count_check" CHECK ("supplements"."dose_count" between 1 and 100),
	CONSTRAINT "supplements_label_count_check" CHECK ("supplements"."label_count" between 1 and 100),
	CONSTRAINT "supplements_nutrients_check" CHECK (jsonb_typeof("supplements"."nutrients") = 'array')
);
--> statement-breakpoint
ALTER TABLE "supplement_doses" ADD CONSTRAINT "supplement_doses_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplement_doses" ADD CONSTRAINT "supplement_doses_supplement_id_supplements_id_fk" FOREIGN KEY ("supplement_id") REFERENCES "public"."supplements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplements" ADD CONSTRAINT "supplements_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "supplement_doses_user_id_local_date_idx" ON "supplement_doses" USING btree ("user_id","local_date");--> statement-breakpoint
CREATE INDEX "supplements_user_id_idx" ON "supplements" USING btree ("user_id");