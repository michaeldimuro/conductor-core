ALTER TABLE `chat_messages` ADD `kind` text DEFAULT 'message' NOT NULL;--> statement-breakpoint
ALTER TABLE `chat_messages` ADD `refs` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `chat_messages` ADD `read_at` integer;--> statement-breakpoint
UPDATE `chat_messages` SET `read_at` = `created_at`;