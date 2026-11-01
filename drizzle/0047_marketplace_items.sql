CREATE TABLE "marketplace_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"price" numeric NOT NULL,
	"compare_at_price" numeric,
	"image_url" text NOT NULL,
	"product_url" text NOT NULL,
	"sold_out" boolean DEFAULT false NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "marketplace_items_one_pinned_uq" ON "marketplace_items" USING btree ("pinned") WHERE "marketplace_items"."pinned" = true;--> statement-breakpoint
CREATE INDEX "marketplace_items_order_idx" ON "marketplace_items" USING btree ("sold_out","position");