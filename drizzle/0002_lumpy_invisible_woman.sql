CREATE TYPE "public"."listing_status" AS ENUM('draft', 'pending_review', 'published', 'rejected', 'closed', 'archived');--> statement-breakpoint
CREATE TYPE "public"."listing_type" AS ENUM('rent', 'sale');--> statement-breakpoint
CREATE TYPE "public"."media_status" AS ENUM('uploaded', 'processing', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."property_type" AS ENUM('house', 'apartment', 'room', 'land', 'commercial');--> statement-breakpoint
CREATE TABLE "listing_media" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"listing_id" uuid NOT NULL,
	"storage_key" text NOT NULL,
	"thumb_key" text,
	"status" "media_status" DEFAULT 'uploaded' NOT NULL,
	"position" smallint DEFAULT 0 NOT NULL,
	"content_hash" text NOT NULL,
	"width" integer,
	"height" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "listings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"listing_type" "listing_type" NOT NULL,
	"property_type" "property_type" NOT NULL,
	"price_rwf" bigint NOT NULL,
	"bedrooms" smallint,
	"bathrooms" smallint,
	"area_sqm" numeric(10, 2),
	"district" text NOT NULL,
	"sector" text,
	"address_text" text NOT NULL,
	"location" geography(Point,4326) NOT NULL,
	"amenities" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" "listing_status" DEFAULT 'draft' NOT NULL,
	"fingerprint" text NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "listings_price_rwf_positive" CHECK ("listings"."price_rwf" > 0),
	CONSTRAINT "listings_bedrooms_range" CHECK ("listings"."bedrooms" IS NULL OR ("listings"."bedrooms" >= 0 AND "listings"."bedrooms" <= 20))
);
--> statement-breakpoint
ALTER TABLE "listing_media" ADD CONSTRAINT "listing_media_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "listing_media_listing_position_idx" ON "listing_media" USING btree ("listing_id","position");--> statement-breakpoint
CREATE INDEX "listings_location_gist_idx" ON "listings" USING gist ("location");--> statement-breakpoint
CREATE INDEX "listings_status_published_id_idx" ON "listings" USING btree ("status","published_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "listings_tenant_status_idx" ON "listings" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "listings_district_type_price_idx" ON "listings" USING btree ("district","listing_type","price_rwf");--> statement-breakpoint
CREATE INDEX "listings_amenities_gin_idx" ON "listings" USING gin ("amenities");