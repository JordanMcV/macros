ALTER TABLE "operations" DROP CONSTRAINT "operations_status_check";--> statement-breakpoint
CREATE INDEX "food_servings_live_idx" ON "food_servings" USING btree ("food_id","created_at","id") WHERE "food_servings"."retired_at" is null;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_status_check" CHECK ("operations"."status" in ('pending', 'applied', 'rejected'));--> statement-breakpoint
-- An operation's identity never changes. A pending operation completes once, inside its claiming
-- transaction, which writes status, result, affected, and before_images. After that only undone_by
-- may change, once, from null. So no update can erase history or free a key to be claimed again.
CREATE FUNCTION guard_operation_update() RETURNS trigger AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.grant_id IS DISTINCT FROM OLD.grant_id
    OR NEW.client IS DISTINCT FROM OLD.client
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
    OR NEW.resolved_date IS DISTINCT FROM OLD.resolved_date
    OR NEW.resolved_time_zone IS DISTINCT FROM OLD.resolved_time_zone
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'operations identity columns are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'pending' THEN
    IF NEW.status NOT IN ('applied', 'rejected') THEN
      RAISE EXCEPTION 'a pending operation can only complete' USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status
    OR NEW.result IS DISTINCT FROM OLD.result
    OR NEW.affected IS DISTINCT FROM OLD.affected
    OR NEW.before_images IS DISTINCT FROM OLD.before_images THEN
    RAISE EXCEPTION 'a completed operation is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.undone_by IS DISTINCT FROM OLD.undone_by AND (OLD.undone_by IS NOT NULL OR NEW.status <> 'applied') THEN
    RAISE EXCEPTION 'undone_by is set once, on an applied operation' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER operations_guard_update BEFORE UPDATE ON operations
  FOR EACH ROW EXECUTE FUNCTION guard_operation_update();
