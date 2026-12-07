CREATE TABLE `plugin_access` (
	`org_id` text NOT NULL,
	`plugin_id` text NOT NULL,
	`mode` text NOT NULL,
	`agent_ids` text DEFAULT '[]' NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`org_id`, `plugin_id`),
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `plugins` (
	`id` text PRIMARY KEY NOT NULL,
	`manifest` text,
	`status` text DEFAULT 'not_installed' NOT NULL,
	`installed_version` text,
	`latest_version` text,
	`checked_at` integer,
	`diff` text,
	`skill_names` text DEFAULT '[]' NOT NULL,
	`error` text,
	`installed_at` integer,
	`updated_at` integer NOT NULL
);
