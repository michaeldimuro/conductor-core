CREATE TABLE `memory_edges` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`subject` text NOT NULL,
	`subject_key` text NOT NULL,
	`relation` text NOT NULL,
	`object` text NOT NULL,
	`object_key` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`confidence` real DEFAULT 0.7 NOT NULL,
	`mentions` integer DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`source_run_id` text,
	`author_kind` text NOT NULL,
	`author_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_edges_triple` ON `memory_edges` (`org_id`,`subject_key`,`relation`,`object_key`);--> statement-breakpoint
CREATE INDEX `memory_edges_subject` ON `memory_edges` (`org_id`,`subject_key`,`status`);--> statement-breakpoint
CREATE INDEX `memory_edges_object` ON `memory_edges` (`org_id`,`object_key`,`status`);