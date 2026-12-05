ALTER TABLE "hosts" ALTER COLUMN "username" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "host_id" uuid;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_host_idx" ON "events" USING btree ("host_id");--> statement-breakpoint
-- Событие Ясвами — к Host его автора (ADR-0016).
UPDATE "events" e SET "host_id" = h."id"
FROM (SELECT DISTINCT ON ("user_id") "id", "user_id" FROM "hosts" WHERE "user_id" IS NOT NULL ORDER BY "user_id", "created_at") h
WHERE e."user_id" = h."user_id";--> statement-breakpoint
-- Собранное — к Host по контакту анонса, как раньше находила связь по нику: найденный в Telegram раньше заготовки команды.
UPDATE "events" e SET "host_id" = h."id"
FROM (SELECT DISTINCT ON ("username") "id", "username" FROM "hosts" WHERE "username" IS NOT NULL ORDER BY "username", "telegram_id" IS NULL, "created_at") h
WHERE e."host_id" IS NULL AND lower(e."telegram_username") = h."username";
