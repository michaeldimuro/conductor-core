-- Agents own their memory: nothing waits for the owner any more. Every row of the old review queue
-- becomes a live memory of the agent it came from.
-- Owner preferences inferred from untrusted outside content stay that agent's own belief about the
-- owner; they are never pushed onto every agent in the organization.
UPDATE `memories` SET `scope` = 'agent', `kind` = 'semantic', `entity` = coalesce(`entity`, 'owner'),
  `scope_id` = (SELECT `agent_id` FROM `runs` WHERE `runs`.`id` = `memories`.`source_run_id`)
WHERE `status` = 'review' AND `kind` = 'owner_model'
  AND EXISTS (SELECT 1 FROM `runs` WHERE `runs`.`id` = `memories`.`source_run_id`);
--> statement-breakpoint
-- Department/organization memories an agent wrote without the autonomy to share them: kept as its own.
UPDATE `memories` SET `scope` = 'agent', `scope_id` = substr(`author`, 7)
WHERE `status` = 'review' AND `scope` <> 'agent' AND `author` LIKE 'agent:%' AND `kind` NOT IN ('owner_model', 'profile');
--> statement-breakpoint
UPDATE `memories` SET `status` = 'active' WHERE `status` = 'review';
