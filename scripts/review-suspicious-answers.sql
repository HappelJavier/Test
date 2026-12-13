-- Drift includes delivery latency, client scheduling and queueing; it is not proof of cheating.
-- All client_* measurements are self-reported; received_at is captured by the backend.
SELECT id, received_at, recorded_at, scope, quiz_instance_id, round_id,
       user_id, twitch_user_id, display_name, question_id, question_text,
       selected_option, answer_text, client_elapsed_ms, server_elapsed_ms,
       drift_ms, threshold_ms, question_started_at, client_started_at,
       client_sent_at, reasons, accepted
FROM suspicious_answers
ORDER BY received_at DESC, id DESC
LIMIT 200;
