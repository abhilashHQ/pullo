ALTER TABLE "runs" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
UPDATE "runs" SET "lease_expires_at" = "heartbeat_at" + interval '30 seconds'
WHERE "status" = 'running';
