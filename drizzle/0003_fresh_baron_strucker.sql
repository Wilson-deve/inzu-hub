CREATE TYPE "public"."viewing_booking_status" AS ENUM('held', 'confirmed', 'completed', 'cancelled', 'expired', 'no_show');--> statement-breakpoint
CREATE TYPE "public"."viewing_slot_status" AS ENUM('open', 'held', 'booked', 'closed', 'cancelled');--> statement-breakpoint
CREATE TABLE "viewing_bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slot_id" uuid NOT NULL,
	"listing_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"renter_id" uuid NOT NULL,
	"status" "viewing_booking_status" DEFAULT 'held' NOT NULL,
	"hold_expires_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "viewing_slots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"listing_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"deposit_rwf" bigint DEFAULT 0 NOT NULL,
	"status" "viewing_slot_status" DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "viewing_slots_ends_after_starts" CHECK ("viewing_slots"."ends_at" > "viewing_slots"."starts_at"),
	CONSTRAINT "viewing_slots_deposit_non_negative" CHECK ("viewing_slots"."deposit_rwf" >= 0)
);
--> statement-breakpoint
ALTER TABLE "viewing_bookings" ADD CONSTRAINT "viewing_bookings_slot_id_viewing_slots_id_fk" FOREIGN KEY ("slot_id") REFERENCES "public"."viewing_slots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewing_bookings" ADD CONSTRAINT "viewing_bookings_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewing_bookings" ADD CONSTRAINT "viewing_bookings_renter_id_users_id_fk" FOREIGN KEY ("renter_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewing_bookings" ADD CONSTRAINT "viewing_bookings_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewing_slots" ADD CONSTRAINT "viewing_slots_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "viewing_slots" ADD CONSTRAINT "viewing_slots_agent_id_users_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "viewing_bookings_one_active_per_slot_idx" ON "viewing_bookings" USING btree ("slot_id") WHERE "viewing_bookings"."status" IN ('held', 'confirmed');--> statement-breakpoint
CREATE INDEX "viewing_bookings_renter_status_idx" ON "viewing_bookings" USING btree ("renter_id","status");--> statement-breakpoint
CREATE INDEX "viewing_bookings_tenant_status_idx" ON "viewing_bookings" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "viewing_bookings_hold_expires_idx" ON "viewing_bookings" USING btree ("hold_expires_at") WHERE "viewing_bookings"."status" = 'held';--> statement-breakpoint
CREATE INDEX "viewing_slots_listing_starts_idx" ON "viewing_slots" USING btree ("listing_id","starts_at");--> statement-breakpoint
CREATE INDEX "viewing_slots_agent_starts_idx" ON "viewing_slots" USING btree ("agent_id","starts_at");--> statement-breakpoint
CREATE INDEX "viewing_slots_tenant_status_idx" ON "viewing_slots" USING btree ("tenant_id","status");