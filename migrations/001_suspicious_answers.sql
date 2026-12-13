-- Additive migration: audit snapshots intentionally have no foreign keys.
-- Preserve evidence when quizzes/questions/users are edited, merged or deleted.
CREATE TABLE IF NOT EXISTS suspicious_answers (
    id BIGSERIAL PRIMARY KEY,
    scope TEXT NOT NULL,
    quiz_id INTEGER,
    quiz_instance_id INTEGER,
    round_id UUID,
    submitted_round_id TEXT,
    user_id INTEGER,
    twitch_user_id TEXT,
    display_name TEXT,
    socket_id TEXT,
    question_id INTEGER,
    submitted_question_id TEXT,
    question_text TEXT,
    question_options JSONB,
    selected_option JSONB,
    answer_text TEXT,
    client_elapsed_ms DOUBLE PRECISION,
    declared_elapsed JSONB,
    server_elapsed_ms DOUBLE PRECISION,
    drift_ms DOUBLE PRECISION,
    threshold_ms INTEGER NOT NULL,
    question_started_at TIMESTAMPTZ,
    received_at TIMESTAMPTZ NOT NULL,
    client_started_at TIMESTAMPTZ,
    client_sent_at TIMESTAMPTZ,
    reasons TEXT[] NOT NULL,
    accepted BOOLEAN NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS suspicious_answers_received_idx ON suspicious_answers (received_at DESC);
CREATE INDEX IF NOT EXISTS suspicious_answers_user_idx ON suspicious_answers (twitch_user_id, received_at DESC);
CREATE INDEX IF NOT EXISTS suspicious_answers_instance_idx ON suspicious_answers (quiz_instance_id, question_id);
