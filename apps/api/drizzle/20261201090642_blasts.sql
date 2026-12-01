CREATE TABLE "blasts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"recipient_group" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"media" jsonb,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"recipient_count" integer NOT NULL,
	"sent_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"sender_id" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "blasts_created_idx" ON "blasts" USING btree ("created_at");