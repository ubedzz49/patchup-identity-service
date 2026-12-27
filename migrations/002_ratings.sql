-- v2: star ratings from families, one per expert per case (case-service sends each once)
ALTER TABLE expert_stats ADD COLUMN IF NOT EXISTS rating_sum INT NOT NULL DEFAULT 0;
ALTER TABLE expert_stats ADD COLUMN IF NOT EXISTS rating_count INT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS expert_rating_log (
  user_id UUID NOT NULL,
  case_id UUID NOT NULL,
  stars INT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, case_id)
);
-- the gateway polls blocked accounts every few seconds
CREATE INDEX IF NOT EXISTS users_blocked_idx ON users (id) WHERE status <> 'active';
