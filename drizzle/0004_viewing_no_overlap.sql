-- Custom SQL migration file, put your code below! --
ALTER TABLE "viewing_slots"
  ADD CONSTRAINT "viewing_slots_agent_no_overlap"
  EXCLUDE USING gist (
    "agent_id" WITH =,
    tstzrange("starts_at", "ends_at") WITH &&
  )
  WHERE ("status" <> 'cancelled');