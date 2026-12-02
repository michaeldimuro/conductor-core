-- One-time recalibration (memory outcome feedback, 0012). Until now confidence only ever rose:
-- reflection stored whatever the model claimed (often 1.0), and merges kept the maximum. Bring
-- learned memories back to what one transcript can justify, so outcome feedback has room to move
-- them. Pinned memories, the owner's own, and reviewer lessons (already 0.85/0.65) are untouched.

-- Facts, procedures and owner preferences drawn from work that did not succeed: 0.7 at most.
UPDATE `memories` SET `confidence` = 0.7
WHERE `status` IN ('active', 'review') AND `pinned` = 0 AND `author` IN ('reflection', 'dream')
  AND `kind` IN ('procedural', 'semantic', 'owner_model') AND `confidence` > 0.7
  AND EXISTS (SELECT 1 FROM `runs` r WHERE r.`id` = `memories`.`source_run_id` AND json_extract(r.`grade`, '$.success') = 0);
--> statement-breakpoint
-- Everything else reflection extracted or consolidation shared: the extraction cap, 0.8.
UPDATE `memories` SET `confidence` = 0.8
WHERE `status` IN ('active', 'review') AND `pinned` = 0 AND `author` IN ('reflection', 'dream')
  AND `kind` IN ('lesson', 'procedural', 'semantic', 'owner_model') AND `confidence` > 0.8
  AND `content` NOT LIKE 'Reviewer %';
--> statement-breakpoint
-- What agents wrote themselves: below the outcome ceiling, so a self-assessed 1.0 is not beyond evidence.
UPDATE `memories` SET `confidence` = 0.9
WHERE `status` IN ('active', 'review') AND `pinned` = 0 AND `author` LIKE 'agent:%'
  AND `kind` IN ('lesson', 'procedural', 'semantic', 'owner_model') AND `confidence` > 0.9;
