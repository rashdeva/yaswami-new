CREATE TABLE "news" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"image" "bytea",
	"image_at" timestamp with time zone,
	"button_label" text NOT NULL,
	"screen" text NOT NULL,
	"audience" text NOT NULL,
	"feature" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "news_status_check" CHECK ("news"."status" in ('draft', 'sending', 'sent'))
);
--> statement-breakpoint
CREATE TABLE "news_deliveries" (
	"news_id" uuid NOT NULL,
	"user_id" bigint NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"sent_at" timestamp with time zone,
	"clicked_at" timestamp with time zone,
	CONSTRAINT "news_deliveries_news_id_user_id_pk" PRIMARY KEY("news_id","user_id"),
	CONSTRAINT "news_deliveries_status_check" CHECK ("news_deliveries"."status" in ('queued', 'sent', 'failed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "news_deliveries" ADD CONSTRAINT "news_deliveries_news_id_news_id_fk" FOREIGN KEY ("news_id") REFERENCES "public"."news"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "news_deliveries" ADD CONSTRAINT "news_deliveries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "news_deliveries_queue_idx" ON "news_deliveries" USING btree ("status","news_id");