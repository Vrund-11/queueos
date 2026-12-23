DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'slot_buckets_no_overlap_active'
  ) THEN
    ALTER TABLE "slot_buckets"
      ADD CONSTRAINT "slot_buckets_no_overlap_active"
      EXCLUDE USING gist (
        "branch_id" WITH =,
        "service_id" WITH =,
        tstzrange("slot_start", "slot_end", '[)') WITH &&
      )
      WHERE ("booked_count" > 0);
  END IF;
END $$;
