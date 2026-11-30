ALTER TABLE "host_searches" ALTER COLUMN "host_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "host_searches" ADD COLUMN "user_id" bigint;--> statement-breakpoint
ALTER TABLE "host_searches" ADD COLUMN "city_id" text;--> statement-breakpoint
-- Поиск теперь принадлежит человеку: до сих пор он был у организатора — переносим его владельца и город.
UPDATE "host_searches" s SET "user_id" = h."user_id", "city_id" = CASE WHEN s."status" IN ('queued', 'done') THEN h."city_id" END FROM "hosts" h WHERE h."id" = s."host_id";--> statement-breakpoint
-- Запросы организатора, который так и не вошёл: их никто не видел и сборщик по ним не искал.
DELETE FROM "host_searches" WHERE "user_id" IS NULL;--> statement-breakpoint
ALTER TABLE "host_searches" ALTER COLUMN "user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "host_searches" ADD CONSTRAINT "host_searches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "host_searches" ADD CONSTRAINT "host_searches_city_id_cities_id_fk" FOREIGN KEY ("city_id") REFERENCES "public"."cities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "host_searches_user_idx" ON "host_searches" USING btree ("user_id");