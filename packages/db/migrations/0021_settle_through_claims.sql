ALTER TABLE "attempt_service" ADD COLUMN "estimated_seconds" double precision;--> statement-breakpoint
ALTER TABLE "attempt_service" ADD COLUMN "weight_at_claim" double precision;--> statement-breakpoint
ALTER TABLE "attempt_service" ADD COLUMN "charged_entry" integer;--> statement-breakpoint
-- Settlements recorded so far were applied to tenant_sched when they committed.
ALTER TABLE "attempt_service" ADD COLUMN "applied" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "attempt_service" ALTER COLUMN "applied" SET DEFAULT false;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "charged_entry" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_sched" ADD COLUMN "entries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "attempt_service_pending_idx" ON "attempt_service" USING btree ("tenant_id") WHERE not "attempt_service"."applied";