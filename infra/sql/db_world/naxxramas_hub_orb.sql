-- Naxxramas (map 533): the hub's teleport orb works only once all four wings
-- are cleared, as in 3.3.5a.
--
-- The orb in the hub (gameobject 202278, spawn guid 268048) is a goober whose
-- use casts spell 72617 on the user, which teleports to the Frostwyrm Lair
-- (spell_target_position 72617). The pinned core spawns it with no condition,
-- script or lock, so using it took a raid to Sapphiron with no wing cleared.
-- The hub's portal trigger beside it (areatrigger 4156,
-- at_naxxramas_hub_portal in instance_naxxramas.cpp) already refuses the same
-- trip until the four wing-end encounters are DONE; these rows give the orb's
-- spell that same gate. A use before then fails the cast (CheckCast's spell
-- conditions), so the client is answered with a cast failure and nobody moves.
--
-- Four rows in ElseGroup 0 (ANDed): condition 13 (CONDITION_INSTANCE_INFO) on
-- the caster, value3 2 (INSTANCE_INFO_BOSS_STATE), value2 3 (DONE), value1
-- the boss ids of naxxramas.h: 8 Maexxna, 5 Loatheb, 9 Thaddius, 12 the Four
-- Horsemen. The return orb in the lair (202277, spell 72613) is untouched.
--
-- Applied by dbimport as a CUSTOM update (infra/docker/server.Dockerfile
-- copies this directory to data/sql/custom/db_world in the db-import image),
-- so it must stay re-applicable: delete, then insert.

DELETE FROM `conditions` WHERE `SourceTypeOrReferenceId` = 17 AND `SourceEntry` = 72617;
INSERT INTO `conditions` (`SourceTypeOrReferenceId`, `SourceGroup`, `SourceEntry`, `SourceId`, `ElseGroup`, `ConditionTypeOrReference`, `ConditionTarget`, `ConditionValue1`, `ConditionValue2`, `ConditionValue3`, `NegativeCondition`, `ErrorType`, `ErrorTextId`, `ScriptName`, `Comment`) VALUES
(17, 0, 72617, 0, 0, 13, 0, 8, 3, 2, 0, 0, 0, '', 'Naxxramas hub orb (spell 72617): boss 8 done'),
(17, 0, 72617, 0, 0, 13, 0, 5, 3, 2, 0, 0, 0, '', 'Naxxramas hub orb (spell 72617): boss 5 done'),
(17, 0, 72617, 0, 0, 13, 0, 9, 3, 2, 0, 0, 0, '', 'Naxxramas hub orb (spell 72617): boss 9 done'),
(17, 0, 72617, 0, 0, 13, 0, 12, 3, 2, 0, 0, 0, '', 'Naxxramas hub orb (spell 72617): boss 12 done');
