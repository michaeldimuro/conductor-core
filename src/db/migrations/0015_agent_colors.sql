ALTER TABLE `agents` ADD `color` text;--> statement-breakpoint
UPDATE `agents` SET `color` = (CASE abs(random()) % 12
  WHEN 0 THEN '#ef6351' WHEN 1 THEN '#f4a259' WHEN 2 THEN '#f2c14e' WHEN 3 THEN '#8cc084'
  WHEN 4 THEN '#4cb18f' WHEN 5 THEN '#3fa7c4' WHEN 6 THEN '#5b8def' WHEN 7 THEN '#8b6fe8'
  WHEN 8 THEN '#c86fd6' WHEN 9 THEN '#ec6fa6' WHEN 10 THEN '#a47551' ELSE '#6b7a8f' END)
WHERE `color` IS NULL;
