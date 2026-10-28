-- The operation ledger keeps every row, so a late replay of an idempotency key is always detected
-- and undo can always find its before-images (SDD 10.1).
CREATE FUNCTION refuse_operation_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'operations rows are never deleted' USING ERRCODE = 'restrict_violation';
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER operations_no_delete BEFORE DELETE ON operations
  FOR EACH ROW EXECUTE FUNCTION refuse_operation_delete();
--> statement-breakpoint
CREATE TRIGGER operations_no_truncate BEFORE TRUNCATE ON operations
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_operation_delete();
