-- a short call between our team and every new expert before approval
CREATE TABLE verify_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expert_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scheduled_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','held','expert_no_show','admin_no_show')),
  admin_joined_at TIMESTAMPTZ,
  expert_joined_at TIMESTAMPTZ,
  resolved_by TEXT CHECK (resolved_by IN ('admin','auto')),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- one open call per expert at a time
CREATE UNIQUE INDEX verify_calls_open_idx ON verify_calls (expert_id) WHERE status = 'scheduled';
CREATE INDEX verify_calls_due_idx ON verify_calls (scheduled_at) WHERE status = 'scheduled';

-- misses that count (admin misses never do); the 5th denies the profile
ALTER TABLE expert_profiles ADD COLUMN verify_no_shows INT NOT NULL DEFAULT 0;
