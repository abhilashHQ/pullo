CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"key_hash" text NOT NULL,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "sched_floor" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"vtime" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "sched_floor_singleton" CHECK ("sched_floor"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "tenant_installations" (
	"tenant_id" uuid NOT NULL,
	"installation_id" bigint PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_sched" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"vtime" double precision DEFAULT 0 NOT NULL,
	"service_seconds" double precision DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"weight" double precision DEFAULT 1 NOT NULL,
	"max_running" integer,
	"max_queued" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_name_unique" UNIQUE("name"),
	CONSTRAINT "tenants_weight_positive" CHECK ("tenants"."weight" > 0),
	CONSTRAINT "tenants_max_running_positive" CHECK ("tenants"."max_running" > 0),
	CONSTRAINT "tenants_max_queued_positive" CHECK ("tenants"."max_queued" > 0)
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_installations" ADD CONSTRAINT "tenant_installations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_sched" ADD CONSTRAINT "tenant_sched_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
INSERT INTO "tenants" ("id", "name") VALUES ('00000000-0000-0000-0000-000000000001', 'default');
--> statement-breakpoint
INSERT INTO "tenant_sched" ("tenant_id") VALUES ('00000000-0000-0000-0000-000000000001');
--> statement-breakpoint
INSERT INTO "sched_floor" DEFAULT VALUES;
--> statement-breakpoint
UPDATE "sessions" SET "tenant_id" = '00000000-0000-0000-0000-000000000001';
--> statement-breakpoint
UPDATE "runs" SET "tenant_id" = '00000000-0000-0000-0000-000000000001';
--> statement-breakpoint
DO $$
DECLARE extra text;
BEGIN
  SELECT string_agg(quote_literal("id"), ', ' ORDER BY "id") INTO extra FROM "settings" WHERE "id" <> 'default';
  IF extra IS NOT NULL THEN
    RAISE EXCEPTION 'settings rows other than ''default'' have no tenant to move to: %. Only ''default'' was ever read or written. Inspect them, delete them (DELETE FROM settings WHERE id <> ''default''), then rerun the migration.', extra;
  END IF;
END $$;
--> statement-breakpoint
UPDATE "settings" SET "tenant_id" = '00000000-0000-0000-0000-000000000001' WHERE "id" = 'default';
