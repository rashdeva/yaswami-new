CREATE TABLE "host_avatars" (
	"host_id" uuid PRIMARY KEY NOT NULL,
	"data" "bytea" NOT NULL
);
--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "avatar_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "host_avatars" ADD CONSTRAINT "host_avatars_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;