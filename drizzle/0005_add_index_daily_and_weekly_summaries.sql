CREATE TABLE `index_daily` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`trade_date` text NOT NULL,
	`close` real NOT NULL,
	`change_pct` real,
	`fetched_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `index_daily_code_date` ON `index_daily` (`code`,`trade_date`);
--> statement-breakpoint
CREATE TABLE `weekly_summaries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`week_start` text NOT NULL,
	`week_end` text NOT NULL,
	`headline` text NOT NULL,
	`body` text NOT NULL,
	`trading_days` integer,
	`total_inflow_yi` real,
	`best_date` text,
	`best_inflow_yi` real,
	`top_code` text,
	`top_name` text,
	`top_inflow_yi` real,
	`large_inflow_yi` real,
	`small_inflow_yi` real,
	`large_share_pct` real,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `weekly_summaries_week` ON `weekly_summaries` (`week_start`);
