CREATE TABLE "candle_reminder_log" (
	"user_id" integer NOT NULL,
	"candle_date" date NOT NULL,
	"candle_at" timestamp NOT NULL,
	"lead_minutes" smallint NOT NULL,
	"sent_at" timestamp DEFAULT now() NOT NULL,
	"test_key" varchar(16) DEFAULT '' NOT NULL,
	CONSTRAINT "candle_reminder_log_user_id_candle_date_test_key_pk" PRIMARY KEY("user_id","candle_date","test_key")
);
--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "candle_reminder_enabled" boolean;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "candle_reminder_lead_minutes" smallint DEFAULT 60 NOT NULL;--> statement-breakpoint
ALTER TABLE "candle_reminder_log" ADD CONSTRAINT "candle_reminder_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_candle_lead_check" CHECK ("notification_preferences"."candle_reminder_lead_minutes" IN (30, 60, 120));