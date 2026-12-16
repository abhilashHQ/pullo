CREATE TABLE "llm_calls" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"run_id" text,
	"attempt" integer,
	"replica" text NOT NULL,
	"lane" text NOT NULL,
	"requested" text NOT NULL,
	"served" text NOT NULL,
	"failed_over" boolean NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cache_read_tokens" integer NOT NULL,
	"cache_write_tokens" integer NOT NULL,
	"cost_micro_usd" bigint NOT NULL,
	"reserved_micro_usd" bigint,
	"price_version" text NOT NULL,
	"queue_ms" integer NOT NULL,
	"upstream_ms" integer NOT NULL,
	"tries" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_calls_cost_nonnegative" CHECK ("llm_calls"."cost_micro_usd" >= 0),
	CONSTRAINT "llm_calls_status" CHECK ("llm_calls"."status" in ('ok', 'error', 'aborted'))
);
--> statement-breakpoint
CREATE TABLE "llm_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"amount_micro_usd" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "llm_reservations_amount_nonnegative" CHECK ("llm_reservations"."amount_micro_usd" >= 0)
);
--> statement-breakpoint
CREATE TABLE "tenant_usage" (
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"spent_micro_usd" bigint DEFAULT 0 NOT NULL,
	"reserved_micro_usd" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "tenant_usage_tenant_id_day_pk" PRIMARY KEY("tenant_id","day"),
	CONSTRAINT "tenant_usage_spent_nonnegative" CHECK ("tenant_usage"."spent_micro_usd" >= 0),
	CONSTRAINT "tenant_usage_reserved_nonnegative" CHECK ("tenant_usage"."reserved_micro_usd" >= 0)
);
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "daily_budget_micro_usd" bigint;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_reservations" ADD CONSTRAINT "llm_reservations_usage_fk" FOREIGN KEY ("tenant_id","day") REFERENCES "public"."tenant_usage"("tenant_id","day") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_usage" ADD CONSTRAINT "tenant_usage_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "llm_calls_tenant_day_idx" ON "llm_calls" USING btree ("tenant_id","day");--> statement-breakpoint
CREATE INDEX "llm_calls_run_idx" ON "llm_calls" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "llm_reservations_expires_idx" ON "llm_reservations" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_daily_budget_nonnegative" CHECK ("tenants"."daily_budget_micro_usd" >= 0);