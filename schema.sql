-- schema.sql for QuizKyot
-- This file defines the structure of the PostgreSQL database.

-- Base schema for fresh installations; use migrations for existing databases.

-- Table for storing global, reusable questions
CREATE TABLE IF NOT EXISTS questions (
    id SERIAL PRIMARY KEY,
    text VARCHAR(255) NOT NULL,
    options TEXT[] NOT NULL, -- Array of 4 text options
    correct_option INTEGER NOT NULL, -- Index of the correct answer (0-3)
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Table for storing quizzes, which are collections of questions
CREATE TABLE IF NOT EXISTS quizzes (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    last_activated_at TIMESTAMP WITH TIME ZONE
);

-- Table for storing specific instances (runs) of a quiz
CREATE TABLE IF NOT EXISTS quiz_instances (
    id SERIAL PRIMARY KEY,
    quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
    start_time TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    end_time TIMESTAMP WITH TIME ZONE
);

-- Junction table to link questions to quizzes and set a specific time limit
-- This allows a question to be reused in multiple quizzes with different timers.
CREATE TABLE IF NOT EXISTS quiz_questions (
    id SERIAL PRIMARY KEY,
    quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
    question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    time_limit INTEGER NOT NULL, -- Time limit in seconds for this specific instance
    -- Optional: add an order field if you want to force a specific question order
    display_order INTEGER NOT NULL DEFAULT 0
);

-- Table for storing user information
CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    twitch_user_id VARCHAR(255) UNIQUE NOT NULL,
    display_name VARCHAR(255),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Table for storing every single response from a user for a question in a quiz
CREATE TABLE IF NOT EXISTS responses (
    id SERIAL PRIMARY KEY,
    quiz_instance_id INTEGER NOT NULL REFERENCES quiz_instances(id) ON DELETE CASCADE, -- New column
    quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
    question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    selected_option INTEGER NOT NULL,
    response_time_ms INTEGER NOT NULL, -- Response time in milliseconds
    score NUMERIC(10,2) NOT NULL, -- Changed to NUMERIC based on user's previous fix
    is_correct BOOLEAN NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Optional: Indexes can be added to improve query performance on foreign keys
CREATE INDEX IF NOT EXISTS quiz_questions_quiz_idx ON quiz_questions (quiz_id);
CREATE INDEX IF NOT EXISTS quiz_questions_question_idx ON quiz_questions (question_id);
CREATE INDEX IF NOT EXISTS responses_quiz_idx ON responses (quiz_id);
CREATE INDEX IF NOT EXISTS responses_question_idx ON responses (question_id);
CREATE INDEX IF NOT EXISTS responses_user_idx ON responses (user_id);
CREATE INDEX IF NOT EXISTS responses_instance_idx ON responses (quiz_instance_id);

-- Audit history is retained even when the destructive game reset above is used.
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

-- Additive content versioning and independent, immutable match records.
ALTER TABLE questions ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE questions ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS question_versions (
 id BIGSERIAL PRIMARY KEY, question_id INTEGER NOT NULL, revision INTEGER NOT NULL,
 text TEXT NOT NULL, options JSONB NOT NULL, correct_option INTEGER NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), provenance TEXT NOT NULL DEFAULT 'edited',
 UNIQUE(question_id, revision)
);
CREATE TABLE IF NOT EXISTS quiz_versions (
 id BIGSERIAL PRIMARY KEY, quiz_id INTEGER NOT NULL, revision INTEGER NOT NULL, name TEXT NOT NULL,
 content JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(quiz_id, revision)
);
INSERT INTO question_versions(question_id, revision, text, options, correct_option, provenance)
 SELECT id, revision, text, to_jsonb(options), correct_option, 'baseline_at_migration' FROM questions
 ON CONFLICT(question_id, revision) DO NOTHING;
INSERT INTO quiz_versions(quiz_id, revision, name, content)
 SELECT z.id,z.revision,z.name,COALESCE((SELECT jsonb_agg(jsonb_build_object(
 'id',q.id,'revision',q.revision,'text',q.text,'options',q.options,'correct_option',q.correct_option,
 'time_limit',qq.time_limit,'display_order',qq.display_order) ORDER BY qq.display_order,qq.id)
 FROM quiz_questions qq JOIN questions q ON q.id=qq.question_id WHERE qq.quiz_id=z.id),'[]'::jsonb)
 FROM quizzes z ON CONFLICT(quiz_id,revision) DO NOTHING;
CREATE TABLE IF NOT EXISTS game_runs (
 id UUID PRIMARY KEY, quiz_instance_id INTEGER, quiz_id INTEGER NOT NULL, quiz_revision INTEGER NOT NULL,
 quiz_name TEXT NOT NULL, scope TEXT NOT NULL, content JSONB NOT NULL,
 started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), ended_at TIMESTAMPTZ,
 status TEXT NOT NULL DEFAULT 'running', final_scores JSONB,
 history_quality TEXT NOT NULL DEFAULT 'exact'
);
CREATE TABLE IF NOT EXISTS game_rounds (
 id UUID PRIMARY KEY, run_id UUID NOT NULL REFERENCES game_runs(id), position INTEGER NOT NULL,
 question_id INTEGER NOT NULL, question_revision INTEGER NOT NULL, question_text TEXT NOT NULL,
 options JSONB NOT NULL, correct_option INTEGER NOT NULL, time_limit INTEGER NOT NULL,
 starts_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ NOT NULL, accept_until TIMESTAMPTZ NOT NULL,
 closed_at TIMESTAMPTZ, UNIQUE(run_id,position)
);
CREATE TABLE IF NOT EXISTS game_answers (
 id BIGSERIAL PRIMARY KEY, run_id UUID NOT NULL REFERENCES game_runs(id),
 round_id UUID NOT NULL REFERENCES game_rounds(id), user_id INTEGER NOT NULL,
 twitch_user_id TEXT NOT NULL, display_name TEXT NOT NULL, selected_option INTEGER NOT NULL,
 answer_text TEXT NOT NULL, option_order JSONB, elapsed_ms DOUBLE PRECISION NOT NULL,
 server_elapsed_ms DOUBLE PRECISION NOT NULL, drift_ms DOUBLE PRECISION NOT NULL,
 received_at TIMESTAMPTZ NOT NULL, client_started_at TIMESTAMPTZ, client_sent_at TIMESTAMPTZ,
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), score INTEGER NOT NULL, is_correct BOOLEAN NOT NULL,
 UNIQUE(round_id,user_id)
);
CREATE TABLE IF NOT EXISTS game_events (
 id BIGSERIAL PRIMARY KEY, run_id UUID NOT NULL REFERENCES game_runs(id),
 round_id UUID REFERENCES game_rounds(id), kind TEXT NOT NULL,
 event_at TIMESTAMPTZ NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), payload JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS game_runs_started_idx ON game_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS game_events_run_idx ON game_events(run_id,id);
CREATE INDEX IF NOT EXISTS game_answers_round_idx ON game_answers(round_id,received_at);
CREATE OR REPLACE FUNCTION quizkyot_immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Historical records are append-only' USING ERRCODE='55000'; END $$;
DO $$ DECLARE table_name TEXT; BEGIN
 FOREACH table_name IN ARRAY ARRAY['question_versions','quiz_versions','game_answers','game_events'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname=table_name||'_immutable') THEN
   EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION quizkyot_immutable_record()',table_name||'_immutable',table_name);
  END IF;
 END LOOP;
END $$;

-- Allow closure metadata to advance, but never rewrite a run/round's original content.
CREATE OR REPLACE FUNCTION quizkyot_protect_run_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Historical runs cannot be deleted' USING ERRCODE='55000'; END IF;
 IF ROW(NEW.id,NEW.quiz_instance_id,NEW.quiz_id,NEW.quiz_revision,NEW.quiz_name,NEW.scope,NEW.content,NEW.started_at,NEW.history_quality)
 IS DISTINCT FROM ROW(OLD.id,OLD.quiz_instance_id,OLD.quiz_id,OLD.quiz_revision,OLD.quiz_name,OLD.scope,OLD.content,OLD.started_at,OLD.history_quality)
 THEN RAISE EXCEPTION 'Run content is immutable' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION quizkyot_protect_round_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Historical rounds cannot be deleted' USING ERRCODE='55000'; END IF;
 IF (to_jsonb(NEW)-'closed_at') IS DISTINCT FROM (to_jsonb(OLD)-'closed_at')
 THEN RAISE EXCEPTION 'Round content is immutable' USING ERRCODE='55000'; END IF;
 RETURN NEW;
END $$;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='game_runs_snapshot_guard') THEN
 CREATE TRIGGER game_runs_snapshot_guard BEFORE UPDATE OR DELETE ON game_runs FOR EACH ROW EXECUTE FUNCTION quizkyot_protect_run_snapshot(); END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='game_rounds_snapshot_guard') THEN
 CREATE TRIGGER game_rounds_snapshot_guard BEFORE UPDATE OR DELETE ON game_rounds FOR EACH ROW EXECUTE FUNCTION quizkyot_protect_round_snapshot(); END IF;
END $$;
