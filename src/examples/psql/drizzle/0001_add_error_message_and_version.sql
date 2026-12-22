ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "errorMessage" text;--> statement-breakpoint
UPDATE "subscriptions" SET "errorMessage" = '' WHERE "errorMessage" IS NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ALTER COLUMN "errorMessage" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "version" integer DEFAULT 0 NOT NULL;
