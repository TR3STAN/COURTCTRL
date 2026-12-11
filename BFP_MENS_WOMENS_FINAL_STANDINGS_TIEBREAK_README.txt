COURTCTRL - BFP Men's and Women's Final Standings Tie-Break Update

Scope:
- Applies only when the selected tournament name contains "BFP" and the selected category name contains "Men" or "Women".
- Other tournaments/categories retain their previous standings ordering.

Tie-break rules within each Round Robin bracket:
1. Total match wins remain the primary ranking criterion.
2. If exactly two entries are tied on wins, use their direct head-to-head result. The winner of their match ranks higher.
3. If three or more entries are tied on wins, use total points differential (points scored minus points conceded across their completed Round Robin matches), highest first.
4. If still tied on points differential, total points scored is used as the secondary fallback.

Updated files:
- scoring.php
- display_standings.php

No database schema or match data is changed.

Install:
1. Back up your current COURTCTRL folder and database.
2. Extract this ZIP.
3. Replace the two files in C:\xampp\htdocs\pickleball_tournament\:
   - scoring.php
   - display_standings.php
4. Refresh Scoring & Standings and the public Final Standings display.

Validation:
- PHP syntax checks passed for both updated files.
- This package was not run against the user's live MySQL database; verify the final ordering against the completed BFP men's and women's matches.
