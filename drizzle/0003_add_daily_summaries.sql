CREATE TABLE daily_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  headline TEXT NOT NULL,
  body TEXT NOT NULL,
  total_scale_yi REAL,
  total_inflow_yi REAL,
  mains_inflow_yi REAL,
  inflow_count INTEGER,
  outflow_count INTEGER,
  top_code TEXT,
  top_name TEXT,
  top_inflow_yi REAL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX daily_summaries_date ON daily_summaries (trade_date);
