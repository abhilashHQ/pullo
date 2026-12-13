ALTER TYPE "public"."run_status" ADD VALUE 'waiting';--> statement-breakpoint
CREATE TABLE "run_journal" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"attempt" integer NOT NULL,
	"entry" jsonb NOT NULL,
	"diff" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "runs_one_active_turn_idx";--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "step" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run_journal" ADD CONSTRAINT "run_journal_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "run_journal_run_seq_idx" ON "run_journal" USING btree ("run_id","seq");--> statement-breakpoint
UPDATE "approvals" SET "step" = -"ranked"."n" FROM (SELECT "id", row_number() OVER (PARTITION BY "run_id", "call_id" ORDER BY "created_at") AS "n" FROM "approvals") AS "ranked" WHERE "approvals"."id" = "ranked"."id";--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_run_step_call_idx" ON "approvals" USING btree ("run_id","step","call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_one_active_turn_idx" ON "runs" USING btree ("session_id") WHERE "runs"."status" not in ('succeeded', 'failed', 'error', 'cancelled');