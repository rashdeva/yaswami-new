ALTER TABLE "host_search_matches" ADD COLUMN "author_photo_url" text;--> statement-breakpoint
ALTER TABLE "host_searches" ADD COLUMN "notified_at" timestamp with time zone;