BATTLE OF THE PADDLES — COURTCTRL IMPORT

Contains:
- import_battle_of_paddles.php

The script includes the 30 doubles teams transcribed from the two supplied images:
- Novice: Bracket A (8 teams), Bracket B (8 teams)
- Beginners: Bracket A (7 teams), Bracket B (7 teams)

It creates/reuses the Novice and Beginners Doubles categories, creates/reuses Bracket A and Bracket B, registers teams/players, and directly creates Round Robin fixtures inside the supplied bracket groups:
- Novice: 28 matches per bracket, 56 total
- Beginners: 21 matches per bracket, 42 total
- Total: 98 Round Robin matches

It intentionally does NOT use the normal random bracket-generation action, because the image specifies which teams belong in each bracket.

HOW TO USE
1. Back up the COURTCTRL database in phpMyAdmin (Export).
2. Copy import_battle_of_paddles.php into the TOP-LEVEL pickleball_tournament folder beside index.php.
3. Start Apache and MySQL in XAMPP.
4. Open: http://localhost/pickleball_tournament/import_battle_of_paddles.php
5. Select the existing Battle of the Paddles tournament from the dropdown.
6. Confirm the backup checkbox and click Import.
7. Verify Players & Teams and Brackets.
8. Do NOT click Generate Brackets for these categories; fixtures have already been created.
9. Delete import_battle_of_paddles.php from the server after successful import.

SAFETY
- Uses a database transaction; any error rolls back all changes.
- Stops if either target category already has matches, to protect existing schedules/scores.
- Reuses exact existing team registrations.
- Reuses player records by matching first and last name case-insensitively.
- Does not create or change tournament dates/courts.
- Does not create an elimination bracket; that remains a separate workflow.
- Team spellings are taken from the provided images. Review the preview before importing.
