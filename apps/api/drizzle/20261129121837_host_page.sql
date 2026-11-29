ALTER TABLE "hosts" ADD COLUMN "slug" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "page" jsonb;--> statement-breakpoint
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_slug_unique" UNIQUE("slug");