CREATE TABLE `memory_uses` (
	`rowid` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`org_id` text NOT NULL,
	`run_id` text NOT NULL,
	`memory_id` text NOT NULL,
	`via` text NOT NULL,
	`outcome` text,
	`applied_delta` real DEFAULT 0 NOT NULL,
	`applied_confirm` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_uses_run_memory` ON `memory_uses` (`run_id`,`memory_id`);--> statement-breakpoint
CREATE INDEX `memory_uses_memory_idx` ON `memory_uses` (`memory_id`);--> statement-breakpoint
ALTER TABLE `memories` ADD `confirm_count` integer DEFAULT 0 NOT NULL;