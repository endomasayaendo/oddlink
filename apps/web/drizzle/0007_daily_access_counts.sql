-- Hand-added (not generated). drizzle-kit migrate applies every pending migration in one
-- transaction, so this SET LOCAL lasts until that transaction ends (later migrations applied in the
-- same run included). It bounds how long the foreign key below waits for its SHARE ROW EXCLUSIVE
-- lock on url_mappings, while counted redirects queue behind it: if a long transaction holds the
-- table, the migration fails after 3 seconds and rolls back whole; run it again. It does not bound
-- 0006_enable_rls when that is applied in the same run: 0006 runs first, without a lock timeout, and
-- its ACCESS EXCLUSIVE lock on url_mappings is then already held here.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
CREATE TABLE "daily_access_counts" (
	"url_mapping_id" bigint NOT NULL,
	"day" date NOT NULL,
	"count" bigint NOT NULL,
	CONSTRAINT "daily_access_counts_url_mapping_id_day_pk" PRIMARY KEY("url_mapping_id","day"),
	CONSTRAINT "daily_access_counts_count_positive" CHECK ("daily_access_counts"."count" > 0)
);
--> statement-breakpoint
ALTER TABLE "daily_access_counts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "daily_access_counts" ADD CONSTRAINT "daily_access_counts_url_mapping_id_url_mappings_id_fk" FOREIGN KEY ("url_mapping_id") REFERENCES "public"."url_mappings"("id") ON DELETE restrict ON UPDATE no action;