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