ALTER TABLE `goals` ADD `unit` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `goals` ADD `start_value` real;--> statement-breakpoint
ALTER TABLE `goals` ADD `target_value` real;--> statement-breakpoint
ALTER TABLE `goals` ADD `current_value` real;--> statement-breakpoint
ALTER TABLE `goals` ADD `metric_updated_at` integer;--> statement-breakpoint
ALTER TABLE `goals` ADD `metric_source` text;--> statement-breakpoint
ALTER TABLE `issues` ADD `due` integer;--> statement-breakpoint
ALTER TABLE `issues` ADD `checks` text DEFAULT '[]' NOT NULL;