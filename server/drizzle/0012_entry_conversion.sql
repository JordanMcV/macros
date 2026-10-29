ALTER TABLE "diary_entries" DROP CONSTRAINT "diary_entries_food_shape_check";--> statement-breakpoint
ALTER TABLE "diary_entries" ADD COLUMN "conversion" jsonb;--> statement-breakpoint
-- Backfill existing food entries before the constraint needs a conversion. A serving entry used the
-- serving's own amount when it had one in the basis unit, otherwise the snapshot density; a gram or
-- millilitre entry was direct in its own dimension and by density across dimensions.
WITH computed AS (
  SELECT e.id,
    CASE
      WHEN e.quantity_unit = 'serving' THEN
        CASE WHEN EXISTS (
          SELECT 1 FROM "food_servings" s
          WHERE s.id = e.serving_id
            AND ((e.basis_snapshot->>'basis' = 'mass' AND s.grams IS NOT NULL)
              OR (e.basis_snapshot->>'basis' = 'volume' AND s.ml IS NOT NULL))
        ) THEN 'serving' ELSE 'density' END
      WHEN (e.quantity_unit = 'g') = (e.basis_snapshot->>'basis' = 'mass') THEN 'direct'
      ELSE 'density'
    END AS via,
    e.basis_snapshot->'grams_per_ml' AS density
  FROM "diary_entries" e
  WHERE e.food_id IS NOT NULL
)
UPDATE "diary_entries" SET "conversion" = jsonb_build_object(
  'via', computed.via,
  'grams_per_ml', CASE WHEN computed.via = 'density' THEN COALESCE(computed.density, 'null'::jsonb) ELSE 'null'::jsonb END
)
FROM computed WHERE "diary_entries".id = computed.id;--> statement-breakpoint
ALTER TABLE "diary_entries" ADD CONSTRAINT "diary_entries_food_shape_check" CHECK (("diary_entries"."food_id" is null) = ("diary_entries"."quantity" is null) and ("diary_entries"."food_id" is null) = ("diary_entries"."quantity_unit" is null) and ("diary_entries"."food_id" is null) = ("diary_entries"."amount" is null) and ("diary_entries"."food_id" is null) = ("diary_entries"."basis_snapshot" is null) and ("diary_entries"."food_id" is null) = ("diary_entries"."conversion" is null));