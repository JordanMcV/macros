CREATE TABLE "sync_rejects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"unit_id" text NOT NULL,
	"source_id" text,
	"reason" text NOT NULL,
	"detail" text,
	"payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_sources" (
	"source" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"cursor" text,
	"cursor_seq" integer DEFAULT 0 NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"next_allowed_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"newest_upstream_at" timestamp with time zone,
	"open_gaps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_sources_source_check" CHECK ("sync_sources"."source" ~ '^[a-z][a-z0-9_-]{0,31}$'),
	CONSTRAINT "sync_sources_cursor_seq_check" CHECK ("sync_sources"."cursor_seq" >= 0),
	CONSTRAINT "sync_sources_failures_check" CHECK ("sync_sources"."consecutive_failures" >= 0),
	CONSTRAINT "sync_sources_open_gaps_check" CHECK (jsonb_typeof("sync_sources"."open_gaps") = 'array')
);
--> statement-breakpoint
CREATE TABLE "sync_units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"unit_id" text NOT NULL,
	"seq" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_allowed_at" timestamp with time zone,
	"url" text,
	"size" bigint,
	"etag" text,
	"cursor" text NOT NULL,
	"range_from" timestamp with time zone,
	"range_to" timestamp with time zone,
	"read_count" integer DEFAULT 0 NOT NULL,
	"inserted_count" integer DEFAULT 0 NOT NULL,
	"updated_count" integer DEFAULT 0 NOT NULL,
	"unchanged_count" integer DEFAULT 0 NOT NULL,
	"rejected_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_units_source_unit_id_unique" UNIQUE("source","unit_id"),
	CONSTRAINT "sync_units_source_seq_unique" UNIQUE("source","seq"),
	CONSTRAINT "sync_units_status_check" CHECK ("sync_units"."status" in ('pending', 'running', 'applied', 'quarantined', 'skipped')),
	CONSTRAINT "sync_units_seq_check" CHECK ("sync_units"."seq" > 0),
	CONSTRAINT "sync_units_attempts_check" CHECK ("sync_units"."attempts" >= 0),
	CONSTRAINT "sync_units_counts_check" CHECK ("sync_units"."read_count" >= 0 and "sync_units"."inserted_count" >= 0 and "sync_units"."updated_count" >= 0 and "sync_units"."unchanged_count" >= 0 and "sync_units"."rejected_count" >= 0),
	CONSTRAINT "sync_units_size_check" CHECK ("sync_units"."size" is null or "sync_units"."size" >= 0),
	CONSTRAINT "sync_units_range_check" CHECK ("sync_units"."range_from" is null or "sync_units"."range_to" is null or "sync_units"."range_from" <= "sync_units"."range_to"),
	CONSTRAINT "sync_units_applied_check" CHECK (("sync_units"."status" = 'applied') = ("sync_units"."applied_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "sync_rejects" ADD CONSTRAINT "sync_rejects_unit_fk" FOREIGN KEY ("source","unit_id") REFERENCES "public"."sync_units"("source","unit_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_units" ADD CONSTRAINT "sync_units_source_sync_sources_source_fk" FOREIGN KEY ("source") REFERENCES "public"."sync_sources"("source") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sync_rejects_source_unit_idx" ON "sync_rejects" USING btree ("source","unit_id");--> statement-breakpoint
CREATE INDEX "sync_units_source_open_idx" ON "sync_units" USING btree ("source","seq") WHERE "sync_units"."status" not in ('applied', 'skipped');