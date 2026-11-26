CREATE TABLE `tracker_events` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`tracker_id` text NOT NULL,
	`record_id` text NOT NULL,
	`kind` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`data` text DEFAULT '{}' NOT NULL,
	`actor_kind` text NOT NULL,
	`actor_id` text,
	`run_id` text,
	`at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tracker_event_record_idx` ON `tracker_events` (`record_id`,`at`);--> statement-breakpoint
CREATE INDEX `tracker_event_tracker_idx` ON `tracker_events` (`tracker_id`,`at`);--> statement-breakpoint
CREATE TABLE `tracker_records` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`tracker_id` text NOT NULL,
	`title` text NOT NULL,
	`stage` text NOT NULL,
	`values` text DEFAULT '{}' NOT NULL,
	`external_ref` text,
	`issue_id` text,
	`owner_agent_id` text,
	`next_at` integer,
	`creator_kind` text DEFAULT 'human' NOT NULL,
	`creator_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`stage_changed_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tracker_record_tracker_idx` ON `tracker_records` (`tracker_id`,`stage`);--> statement-breakpoint
CREATE UNIQUE INDEX `tracker_record_ref_idx` ON `tracker_records` (`tracker_id`,`external_ref`);--> statement-breakpoint
CREATE INDEX `tracker_record_next_idx` ON `tracker_records` (`org_id`,`next_at`);--> statement-breakpoint
CREATE TABLE `trackers` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`item_label` text DEFAULT 'item' NOT NULL,
	`icon` text,
	`fields` text DEFAULT '[]' NOT NULL,
	`stages` text DEFAULT '[]' NOT NULL,
	`goal_id` text,
	`position` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`creator_kind` text DEFAULT 'human' NOT NULL,
	`creator_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tracker_org_slug_idx` ON `trackers` (`org_id`,`slug`);--> statement-breakpoint
CREATE INDEX `tracker_org_idx` ON `trackers` (`org_id`);