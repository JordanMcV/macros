-- undone_by must name an undo operation of the same user. The check is deferred to commit, so the
-- undo operation can still be pending in the transaction that records it.
CREATE FUNCTION check_operation_undone_by() RETURNS trigger AS $$
BEGIN
  IF NEW.undone_by IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM operations u
    WHERE u.id = NEW.undone_by AND u.user_id = NEW.user_id AND u.kind = 'undo'
  ) THEN
    RAISE EXCEPTION 'undone_by must name an undo operation of the same user' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER operations_undone_by_valid AFTER INSERT OR UPDATE OF undone_by ON operations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_operation_undone_by();
