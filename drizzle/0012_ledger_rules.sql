-- Custom SQL migration file, put your code below!
CREATE OR REPLACE FUNCTION prevent_ledger_mutation()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Ledger records in % are immutable; UPDATE and DELETE are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS ledger_entries_immutable_trg ON ledger_entries;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_immutable_trg
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS ledger_transactions_immutable_trg ON ledger_transactions;
--> statement-breakpoint
CREATE TRIGGER ledger_transactions_immutable_trg
BEFORE UPDATE OR DELETE ON ledger_transactions
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION verify_ledger_transaction_balanced()
RETURNS trigger AS $$
DECLARE
  v_debits bigint;
  v_credits bigint;
  v_count int;
BEGIN
  SELECT
    COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount_rwf ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_rwf ELSE 0 END), 0),
    COUNT(*)
  INTO v_debits, v_credits, v_count
  FROM ledger_entries
  WHERE transaction_id = NEW.transaction_id;

  IF v_count < 2 OR v_debits <> v_credits THEN
    RAISE EXCEPTION 'Unbalanced ledger transaction %: debits=% credits=% entries=%',
      NEW.transaction_id, v_debits, v_credits, v_count;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS ledger_entries_balanced_trg ON ledger_entries;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entries_balanced_trg
AFTER INSERT ON ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION verify_ledger_transaction_balanced();
