CREATE TABLE intraday_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  price REAL NOT NULL,
  prev_close REAL,
  est_scale_yi REAL,
  basis_shares_yi REAL NOT NULL,
  basis_date TEXT NOT NULL,
  captured_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX intraday_points_code_date ON intraday_points (code, trade_date);
