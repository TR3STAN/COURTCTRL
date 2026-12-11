COURTCTRL — BFP ROSTER IMPORT

Included: import_bfp_roster.php and this guide.

Roster: Women's Double, Men's Double, and Mixed Doubles. Each category has Bracket A and Bracket B with six teams per bracket: 36 teams, 72 player slots, and 90 Round Robin fixtures (15 per bracket).

Player codes F01, F02, F03, SF01, SF02, and SF03 are preserved as part of each player's first/display name. The inspected application schema has no separate seed-code field in the Players registration workflow.

INSTALL
1. Back up the database using phpMyAdmin.
2. Copy import_bfp_roster.php into the TOP-LEVEL pickleball_tournament folder beside index.php.
3. Start Apache and MySQL.
4. Open http://localhost/pickleball_tournament/import_bfp_roster.php.
5. Select the tournament whose name contains BFP, review the roster, tick the backup confirmation, and submit.
6. Verify the three categories and six brackets in COURTCTRL. Do not use Generate Brackets for these categories; the 90 Round Robin fixtures are already created.
7. Remove import_bfp_roster.php from the server after a successful import.

SAFETY
- Uses one transaction; an error rolls back the entire import.
- Requires the selected tournament name to contain BFP.
- Stops if a target category already has matches.
- Stops if an existing registered team in a target category is not in this supplied roster. Exact existing roster entries may be reused.
- Creates Round Robin fixtures only. It does not assign courts or create elimination matches.
- Review the on-page roster carefully before confirming. PHP syntax was checked; a live database/browser test has not been performed.
