CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  bio TEXT,
  avatar_url TEXT,
  is_admin BOOLEAN NOT NULL DEFAULT false,
  is_banned BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE markers (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  title TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  end_time TIMESTAMPTZ,
  price NUMERIC(10,2) CHECK (price IS NULL OR price >= 0),
  available_from DATE,
  available_to DATE,
  status TEXT NOT NULL DEFAULT 'active',
  is_hidden BOOLEAN NOT NULL DEFAULT false,
  sent_to_admin_at TIMESTAMPTZ
);

-- Tags and many-to-many linking table
CREATE TABLE tags (
  id SERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL
);

CREATE TABLE marker_tags (
  marker_id INTEGER NOT NULL REFERENCES markers(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (marker_id, tag_id)
);

-- Comments on markers
CREATE TABLE comments (
  id SERIAL PRIMARY KEY,
  marker_id INTEGER NOT NULL REFERENCES markers(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_hidden BOOLEAN NOT NULL DEFAULT false
);

-- Favorited markers (user -> marker)
CREATE TABLE favorite_markers (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  marker_id INTEGER NOT NULL REFERENCES markers(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, marker_id)
);

-- Favorited users (user -> other user)
CREATE TABLE favorite_users (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  favorite_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, favorite_user_id),
  CHECK (user_id <> favorite_user_id)
);

-- User tag preferences (weights/scores for ordering search results)
CREATE TABLE user_tag_preferences (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  score INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, tag_id)
);

-- Reports for markers
CREATE TABLE marker_reports (
  id SERIAL PRIMARY KEY,
  marker_id INTEGER REFERENCES markers(id) ON DELETE SET NULL,
  reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Reports for users
CREATE TABLE user_reports (
  id SERIAL PRIMARY KEY,
  reported_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE comment_reports (
  id SERIAL PRIMARY KEY,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE hidden_users (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hidden_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, hidden_user_id),
  CHECK (user_id <> hidden_user_id)
);

CREATE TABLE user_hidden_tags (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, tag_id)
);

CREATE TABLE suspicious_tag_scores (
  tag_id INTEGER PRIMARY KEY REFERENCES tags(id) ON DELETE CASCADE,
  score INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for search and geo
CREATE INDEX IF NOT EXISTS idx_markers_created_at ON markers(created_at);
CREATE INDEX IF NOT EXISTS idx_markers_end_time ON markers(end_time);
CREATE INDEX IF NOT EXISTS idx_tags_name ON tags(LOWER(name));
