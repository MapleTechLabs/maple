-- Feature usage per org per UTC day. The hourly collector adds each closed hour's counts.
CREATE TABLE usage_daily (
	feature TEXT NOT NULL,
	org_id TEXT NOT NULL,
	day INTEGER NOT NULL, -- days since the Unix epoch (UTC)
	events INTEGER NOT NULL,
	PRIMARY KEY (feature, org_id, day)
) WITHOUT ROWID;
CREATE INDEX usage_daily_day ON usage_daily (day, feature);

-- Postgres "ever set up" counts, replaced on each run.
CREATE TABLE feature_ever (
	feature TEXT PRIMARY KEY,
	orgs_ever INTEGER NOT NULL,
	orgs_first_30d INTEGER NOT NULL,
	computed_at INTEGER NOT NULL -- unix ms
) WITHOUT ROWID;

-- Each org's latest plan from server plan events.
CREATE TABLE org_plan (
	org_id TEXT PRIMARY KEY,
	plan TEXT NOT NULL,
	paying INTEGER NOT NULL, -- 0 or 1
	updated_at INTEGER NOT NULL -- unix ms of the plan event
) WITHOUT ROWID;

-- Last fully collected hour per source, so a missed cron catches up.
CREATE TABLE collector_cursor (
	source TEXT PRIMARY KEY,
	hour INTEGER NOT NULL, -- unix seconds of the start of the next hour to collect
	features TEXT NOT NULL DEFAULT '' -- comma-separated feature keys the source feeds
) WITHOUT ROWID;

-- Precomputed page data, rebuilt after each collect so the page reads a few dozen rows.
CREATE TABLE summary (
	feature TEXT NOT NULL,
	window_days INTEGER NOT NULL, -- 7, 30 or 90
	orgs INTEGER NOT NULL,
	prev_orgs INTEGER, -- NULL when collected data does not reach back over the previous window
	repeat_orgs INTEGER NOT NULL, -- orgs active on 3 or more distinct days in the window
	paying_orgs INTEGER NOT NULL,
	events INTEGER NOT NULL,
	end_day INTEGER NOT NULL, -- days since epoch, exclusive: the window is [end_day - window_days, end_day)
	PRIMARY KEY (feature, window_days)
) WITHOUT ROWID;

CREATE TABLE weekly (
	feature TEXT NOT NULL,
	week_start INTEGER NOT NULL, -- days since epoch of the week's first day
	orgs INTEGER NOT NULL,
	PRIMARY KEY (feature, week_start)
) WITHOUT ROWID;

CREATE TABLE collector_runs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	status TEXT NOT NULL, -- running | ok | error
	hours_collected INTEGER NOT NULL DEFAULT 0,
	error TEXT
);
