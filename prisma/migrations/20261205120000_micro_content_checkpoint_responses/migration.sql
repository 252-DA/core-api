ALTER TABLE "micro_content_progress"
ADD COLUMN IF NOT EXISTS "checkpoint_responses" JSONB;
