-- Merge any duplicate platform accounts (owner_id null) created before NULLS NOT DISTINCT.
WITH ranked AS (
  SELECT id, first_value(id) OVER (PARTITION BY type ORDER BY created_at, id) AS keep_id
  FROM ledger_accounts WHERE owner_id IS NULL
)
UPDATE ledger_entries e SET account_id = r.keep_id FROM ranked r WHERE e.account_id = r.id AND r.id <> r.keep_id;--> statement-breakpoint
WITH ranked AS (
  SELECT id, first_value(id) OVER (PARTITION BY type ORDER BY created_at, id) AS keep_id
  FROM ledger_accounts WHERE owner_id IS NULL
)
DELETE FROM ledger_accounts a USING ranked r WHERE a.id = r.id AND r.id <> r.keep_id;--> statement-breakpoint
DROP INDEX "ledger_accounts_owner_type_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "trips_one_active_per_passenger" ON "trips" USING btree ("passenger_id") WHERE status in ('SEARCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS');--> statement-breakpoint
CREATE UNIQUE INDEX "trips_one_active_per_driver" ON "trips" USING btree ("driver_id") WHERE status in ('DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS');--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_owner_type_uq" UNIQUE NULLS NOT DISTINCT("owner_id","type");