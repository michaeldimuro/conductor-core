-- Work waiting only for a time to come gets its own status: `scheduled`, not `blocked`.
-- Its `blocked_reason` keeps the `waiting_until:<ISO time>: <note>` it already had.
UPDATE `issues` SET `status` = 'scheduled'
WHERE `status` = 'blocked' AND `blocked_reason` LIKE 'waiting_until:%';
