CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"errorMessage" text NOT NULL,
	"createdAt" timestamp NOT NULL,
	"updatedAt" timestamp NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"stripeCustomerId" text
);
