CREATE TYPE "public"."momo_network" AS ENUM('MTN', 'TELECEL', 'AIRTELTIGO');--> statement-breakpoint
CREATE TYPE "public"."payout_status" AS ENUM('PENDING', 'PAID', 'FAILED');--> statement-breakpoint
CREATE TABLE "payouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"driver_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"reference" text NOT NULL,
	"network" "momo_network" NOT NULL,
	"number" text NOT NULL,
	"status" "payout_status" DEFAULT 'PENDING' NOT NULL,
	"transfer_code" text,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payouts_reference_unique" UNIQUE("reference")
);
--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "payout_network" "momo_network";--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "payout_number" text;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "payout_name" text;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "paystack_recipient" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "trip_id" uuid;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_driver_id_drivers_user_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payouts_driver_idx" ON "payouts" USING btree ("driver_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payouts_one_pending_uq" ON "payouts" USING btree ("driver_id") WHERE status = 'PENDING';--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_trip_id_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trips"("id") ON DELETE no action ON UPDATE no action;