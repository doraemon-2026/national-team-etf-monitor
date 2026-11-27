DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE etf_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  shares_yi REAL NOT NULL,
  price REAL,
  scale_yi REAL,
  fetched_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX etf_snapshots_code_date ON etf_snapshots (code, trade_date);
--> statement-breakpoint
CREATE TABLE fetch_meta (
  id INTEGER PRIMARY KEY,
  last_fetch_at INTEGER,
  last_fetch_ok INTEGER,
  last_message TEXT
);
--> statement-breakpoint
INSERT INTO etf_snapshots (code, trade_date, shares_yi, price, scale_yi, fetched_at) VALUES ('510300', '2026-11-19', 515.41, NULL, 2092.0, 1795104000000);
--> statement-breakpoint
INSERT INTO etf_snapshots (code, trade_date, shares_yi, price, scale_yi, fetched_at) VALUES ('510310', '2026-11-19', 273.55, NULL, 1079.19, 1795104000000);
