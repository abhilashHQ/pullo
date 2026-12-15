CREATE TABLE "attempt_service" (
	"run_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"tenant_id" uuid NOT NULL,
	"seconds" double precision NOT NULL,
	"settled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attempt_service_run_id_attempt_pk" PRIMARY KEY("run_id","attempt"),
	CONSTRAINT "attempt_service_seconds_nonnegative" CHECK ("attempt_service"."seconds" >= 0)
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "attempt_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "estimated_seconds" double precision;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "weight_at_claim" double precision;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "charge_open" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "attempt_service" ADD CONSTRAINT "attempt_service_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempt_service" ADD CONSTRAINT "attempt_service_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attempt_service_settled_idx" ON "attempt_service" USING btree ("settled_at" DESC NULLS LAST);