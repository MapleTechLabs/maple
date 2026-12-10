-- Materialized folded transcript up to `last_seq`, updated on turn completion and proposal
-- settlement so `history()` only folds `events WHERE seq > last_seq` instead of replaying from 1.
CREATE TABLE IF NOT EXISTS history_snapshot (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	last_seq INTEGER NOT NULL,
	messages TEXT NOT NULL
);
