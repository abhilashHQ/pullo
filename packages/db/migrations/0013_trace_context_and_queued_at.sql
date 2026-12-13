ALTER TABLE "runs" ADD COLUMN "trace_context" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "queued_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "runs" SET "queued_at" = "created_at";
