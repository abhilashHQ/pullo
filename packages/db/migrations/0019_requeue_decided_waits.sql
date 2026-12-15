-- A waiting run leaves only through its pending approval. Before decide and resume became one
-- transaction, a crash between them left runs waiting with nothing pending, so put them back.
UPDATE "runs" SET "status" = 'queued', "queued_at" = now()
WHERE "status"::text = 'waiting'
  AND NOT EXISTS (
    SELECT 1 FROM "approvals" a WHERE a."run_id" = "runs"."id" AND a."status" = 'pending'
  );
