CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone TEXT NOT NULL UNIQUE,
  name TEXT,
  role TEXT NOT NULL CHECK (role IN ('user','psychologist','scholar')),
  religion TEXT CHECK (religion IN ('islam','hinduism','christianity','sikhism','other','none','unsaid')),
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en','hi','ur')),
  gender TEXT CHECK (gender IN ('female','male','other','unsaid')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','banned')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX users_role_idx ON users (role, created_at DESC);

CREATE TABLE expert_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  bio TEXT NOT NULL DEFAULT '',
  headline TEXT NOT NULL DEFAULT '',
  years_experience INT NOT NULL DEFAULT 0 CHECK (years_experience BETWEEN 0 AND 70),
  languages TEXT[] NOT NULL DEFAULT '{}',
  categories TEXT[] NOT NULL DEFAULT '{}',
  qualification TEXT NOT NULL DEFAULT '',
  -- integer paise per minute; product rule is 1 to 20 rupees
  rate_paise INT NOT NULL DEFAULT 100 CHECK (rate_paise BETWEEN 100 AND 2000),
  verification TEXT NOT NULL DEFAULT 'draft' CHECK (verification IN ('draft','pending','approved','rejected')),
  rejection_reason TEXT,
  submitted_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- browse only ever lists approved experts
CREATE INDEX expert_profiles_approved_idx ON expert_profiles (verification) WHERE verification = 'approved';
CREATE INDEX expert_profiles_languages_gin ON expert_profiles USING GIN (languages);
CREATE INDEX expert_profiles_categories_gin ON expert_profiles USING GIN (categories);
CREATE INDEX expert_profiles_pending_idx ON expert_profiles (submitted_at) WHERE verification = 'pending';

CREATE TABLE expert_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  file_name TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX expert_documents_user_idx ON expert_documents (user_id);

-- stats count cases, never minutes: the outcome of a case is what matters
CREATE TABLE expert_stats (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  cases_taken INT NOT NULL DEFAULT 0,
  cases_closed INT NOT NULL DEFAULT 0,
  resolved INT NOT NULL DEFAULT 0,
  partly INT NOT NULL DEFAULT 0,
  unresolved INT NOT NULL DEFAULT 0,
  no_shows INT NOT NULL DEFAULT 0
);

CREATE TABLE expert_category_stats (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  taken INT NOT NULL DEFAULT 0,
  closed INT NOT NULL DEFAULT 0,
  resolved INT NOT NULL DEFAULT 0,
  partly INT NOT NULL DEFAULT 0,
  unresolved INT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, category)
);

-- one row per case an expert joined, so stats updates are idempotent per case
CREATE TABLE expert_case_log (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  case_id UUID NOT NULL,
  category TEXT NOT NULL,
  is_free BOOLEAN NOT NULL,
  closed_outcome TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, case_id)
);

CREATE TABLE admin_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
