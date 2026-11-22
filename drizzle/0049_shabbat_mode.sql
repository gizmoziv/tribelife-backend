CREATE TABLE "shabbat_holds" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"window_end_at" timestamp NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "shabbat_mode_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "shabbat_announcement_seen_at" timestamp;--> statement-breakpoint
ALTER TABLE "shabbat_holds" ADD CONSTRAINT "shabbat_holds_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shabbat_holds_window_end_idx" ON "shabbat_holds" USING btree ("window_end_at");