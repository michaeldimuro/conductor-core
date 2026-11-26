CREATE TABLE `meeting_turns` (
	`id` text PRIMARY KEY NOT NULL,
	`meeting_id` text NOT NULL,
	`org_id` text NOT NULL,
	`speaker` text NOT NULL,
	`source` text NOT NULL,
	`text` text NOT NULL,
	`status` text DEFAULT 'done' NOT NULL,
	`run_id` text,
	`error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `meeting_turn_idx` ON `meeting_turns` (`meeting_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `meetings` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`title` text NOT NULL,
	`agent_ids` text NOT NULL,
	`status` text DEFAULT 'live' NOT NULL,
	`summary` text,
	`action_items` text DEFAULT '[]' NOT NULL,
	`cost_micro_usd` integer DEFAULT 0 NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `meeting_org_idx` ON `meetings` (`org_id`,`started_at`);