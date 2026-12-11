<?php
session_start();
require_once __DIR__ . '/config/database.php';

function h($value) { return htmlspecialchars((string)$value, ENT_QUOTES, 'UTF-8'); }

$groups = array(
    'Novice' => array(
    'A' => array(array('Toto', 'Wilman'), array('Kang2', 'Ryan'), array('MC Arandia', 'Ken Lao'), array('Kish', 'Ton2'), array('Francis', 'Abellera'), array('Jonas', 'Jov'), array('Ralph', 'Weng'), array('Dave', 'Jek')),
    'B' => array(array('Ino', 'Amboy'), array('Sami', 'Jhay Ar'), array('Pipo', 'Pidot'), array('Eloween', 'Yanessa'), array('Kikoy', 'Lucky'), array('Nikki', 'Onac'), array('Garcy', 'Jairus'), array('Benedic', 'Geland'))
),
    'Beginners' => array(
    'A' => array(array('Amber', 'Biore'), array('Bok2', 'Devine'), array('Josh', 'Boy2'), array('Tambok', 'She'), array('Doods', 'Yan2'), array('Apol', 'Marianne'), array('Peka Chu', 'Faith')),
    'B' => array(array('Kaye', 'Ela'), array('Dhonne', 'Clair'), array('Marga', 'Raja'), array('Dale', 'Kongkong'), array('Nelbert', 'Borabog'), array('Val', 'Grechel'), array('Mikay', 'Joy'))
)
);
$token = $_SESSION['botp_import_token'] ?? bin2hex(random_bytes(32));
$_SESSION['botp_import_token'] = $token;
$tournaments = $pdo->query("SELECT tournament_id, tournament_name FROM tournaments ORDER BY created_at DESC, tournament_id DESC")->fetchAll(PDO::FETCH_ASSOC);
$selectedTournamentId = (int)($_POST['tournament_id'] ?? $_GET['tournament_id'] ?? 0);
$message = '';
$error = '';
$summary = null;

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    try {
        if (!hash_equals($_SESSION['botp_import_token'] ?? '', (string)($_POST['csrf_token'] ?? ''))) {
            throw new RuntimeException('Security token expired. Refresh the page and try again.');
        }
        if (($_POST['confirm_import'] ?? '') !== 'YES') throw new RuntimeException('Please confirm the import.');
        $tournamentId = (int)($_POST['tournament_id'] ?? 0);
        if ($tournamentId < 1) throw new RuntimeException('Select the Battle of the Paddles tournament.');

        $tourQuery = $pdo->prepare("SELECT tournament_id, tournament_name FROM tournaments WHERE tournament_id=?");
        $tourQuery->execute([$tournamentId]);
        $tournament = $tourQuery->fetch(PDO::FETCH_ASSOC);
        if (!$tournament) throw new RuntimeException('The selected tournament was not found.');

        $pdo->beginTransaction();
        $findCategory = $pdo->prepare("SELECT category_id, category_type FROM categories WHERE tournament_id=? AND LOWER(TRIM(category_name))=LOWER(?) LIMIT 1");
        $createCategory = $pdo->prepare("INSERT INTO categories(tournament_id,category_name,category_type,game_format) VALUES(?,?,'Doubles','Round Robin + Elimination')");
        $findBracket = $pdo->prepare("SELECT bracket_id FROM brackets WHERE category_id=? AND LOWER(TRIM(bracket_name))=LOWER(?) LIMIT 1");
        $createBracket = $pdo->prepare("INSERT INTO brackets(category_id,bracket_name,bracket_order) VALUES(?,?,?)");
        $countMatches = $pdo->prepare("SELECT COUNT(*) FROM matches WHERE category_id=?");
        $findPlayer = $pdo->prepare("SELECT player_id FROM players WHERE LOWER(TRIM(first_name))=LOWER(?) AND LOWER(TRIM(COALESCE(last_name,'')))=LOWER(?) LIMIT 1");
        $createPlayer = $pdo->prepare("INSERT INTO players(first_name,last_name,gender) VALUES(?,? ,NULL)");
        $findExactEntry = $pdo->prepare("SELECT entry_id, team_id FROM tournament_entries WHERE category_id=? AND LOWER(TRIM(entry_name))=LOWER(?) LIMIT 1");
        $findPlayerConflict = $pdo->prepare("
            SELECT te.entry_name
            FROM tournament_entries te
            JOIN team_members tm ON tm.team_id=te.team_id
            WHERE te.category_id=? AND te.registration_status='Registered' AND tm.player_id IN (?,?)
            LIMIT 1
        ");
        $createTeam = $pdo->prepare("INSERT INTO teams(team_name) VALUES(?)");
        $createMember = $pdo->prepare("INSERT INTO team_members(team_id,player_id) VALUES(?,?)");
        $createEntry = $pdo->prepare("INSERT INTO tournament_entries(category_id,entry_type,team_id,entry_name,registration_status) VALUES(?,'Team',?,?, 'Registered')");
        $createMatch = $pdo->prepare("INSERT INTO matches(category_id,bracket_id,round_name,match_number,entry1_id,entry2_id,match_status) VALUES(?,?,'Round Robin',?,?,?,'Pending')");

        $categoryCount = 0; $bracketCount = 0; $createdTeams = 0; $reusedEntries = 0;
        $createdPlayers = 0; $matchCount = 0; $categorySummary = [];

        foreach ($groups as $categoryName => $brackets) {
            $findCategory->execute([$tournamentId, $categoryName]);
            $category = $findCategory->fetch(PDO::FETCH_ASSOC);
            if (!$category) {
                $createCategory->execute([$tournamentId, $categoryName]);
                $categoryId = (int)$pdo->lastInsertId();
            } else {
                $categoryId = (int)$category['category_id'];
                if ($category['category_type'] !== 'Doubles') {
                    throw new RuntimeException("Category '{$categoryName}' already exists but is not configured as Doubles.");
                }
            }
            $categoryCount++;
            $countMatches->execute([$categoryId]);
            if ((int)$countMatches->fetchColumn() > 0) {
                throw new RuntimeException("Category '{$categoryName}' already has matches. Import stopped to protect its existing brackets, scores, and schedule.");
            }

            $matchNumber = 0;
            $bracketOrder = 0;
            foreach ($brackets as $letter => $teams) {
                $bracketOrder++;
                $bracketName = 'Bracket ' . $letter;
                $findBracket->execute([$categoryId, $bracketName]);
                $bracketId = $findBracket->fetchColumn();
                if (!$bracketId) {
                    $createBracket->execute([$categoryId, $bracketName, $bracketOrder]);
                    $bracketId = (int)$pdo->lastInsertId();
                } else {
                    $bracketId = (int)$bracketId;
                }
                $bracketCount++;

                $entryIds = [];
                foreach ($teams as $pair) {
                    [$playerOneName, $playerTwoName] = $pair;
                    $entryName = $playerOneName . ' / ' . $playerTwoName;
                    $findExactEntry->execute([$categoryId, $entryName]);
                    $existingEntry = $findExactEntry->fetch(PDO::FETCH_ASSOC);

                    if ($existingEntry) {
                        $entryIds[] = (int)$existingEntry['entry_id'];
                        $reusedEntries++;
                        continue;
                    }

                    $playerIds = [];
                    foreach ([$playerOneName, $playerTwoName] as $fullName) {
                        $parts = preg_split('/\s+/', trim($fullName));
                        $lastName = count($parts) > 1 ? array_pop($parts) : '';
                        $firstName = trim(implode(' ', $parts));
                        if ($firstName === '') { $firstName = $lastName; $lastName = ''; }

                        $findPlayer->execute([$firstName, $lastName]);
                        $playerId = $findPlayer->fetchColumn();
                        if (!$playerId) {
                            $createPlayer->execute([$firstName, $lastName]);
                            $playerId = (int)$pdo->lastInsertId();
                            $createdPlayers++;
                        } else {
                            $playerId = (int)$playerId;
                        }
                        $playerIds[] = $playerId;
                    }

                    $findPlayerConflict->execute([$categoryId, $playerIds[0], $playerIds[1]]);
                    $conflict = $findPlayerConflict->fetchColumn();
                    if ($conflict) {
                        throw new RuntimeException("Cannot register '{$entryName}': one or both players are already registered in this category as '{$conflict}'. Please review existing registrations.");
                    }

                    $createTeam->execute([$entryName]);
                    $teamId = (int)$pdo->lastInsertId();
                    $createMember->execute([$teamId, $playerIds[0]]);
                    $createMember->execute([$teamId, $playerIds[1]]);
                    $createEntry->execute([$categoryId, $teamId, $entryName]);
                    $entryIds[] = (int)$pdo->lastInsertId();
                    $createdTeams++;
                }

                // Generate the Round Robin fixtures inside the exact supplied bracket.
                // This deliberately avoids the normal random bracket-distribution workflow.
                $teamCount = count($entryIds);
                for ($i = 0; $i < $teamCount; $i++) {
                    for ($j = $i + 1; $j < $teamCount; $j++) {
                        $matchNumber++;
                        $createMatch->execute([$categoryId, $bracketId, $matchNumber, $entryIds[$i], $entryIds[$j]]);
                        $matchCount++;
                    }
                }
                $categorySummary[$categoryName][$bracketName] = [
                    'teams' => $teamCount,
                    'round_robin_matches' => (int)(($teamCount * ($teamCount - 1)) / 2)
                ];
            }
        }

        $pdo->commit();
        $summary = [
            'tournament' => $tournament['tournament_name'],
            'categories_created_or_reused' => $categoryCount,
            'brackets_created_or_reused' => $bracketCount,
            'new_teams_created' => $createdTeams,
            'existing_entries_reused' => $reusedEntries,
            'new_player_records' => $createdPlayers,
            'round_robin_matches_created' => $matchCount,
            'groups' => $categorySummary
        ];
        $message = 'Battle of the Paddles teams and Round Robin fixtures imported successfully.';
    } catch (Throwable $exception) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        $error = $exception->getMessage();
    }
}
?>
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Battle of the Paddles · Import Teams</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:28px;background:#f2f5fa;color:#172b4d;font:15px/1.5 Arial,sans-serif}
main{max-width:900px;margin:auto;background:#fff;border:1px solid #dce5f1;border-radius:14px;padding:26px;box-shadow:0 8px 28px #17345d12}
h1{margin:0 0 6px;color:#10264b}p{color:#53647d}.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:20px 0}
.tile{padding:14px;border:1px solid #dce5f1;border-radius:10px;background:#f7f9fc}.tile b{display:block;font-size:25px;color:#0f9f78}
.group-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.group{border:1px solid #dce5f1;border-radius:10px;padding:14px}.group h3{margin:0 0 8px;color:#10264b}.group ol{margin:0;padding-left:22px}.group li{padding:3px 0}
label{display:block;margin:16px 0 6px;font-weight:bold}select{width:100%;max-width:520px;padding:11px;border:1px solid #bdcadd;border-radius:8px;background:white}
button{margin-top:18px;background:#0f896c;color:white;border:0;border-radius:8px;padding:12px 18px;font-weight:bold;cursor:pointer}
.warning,.ok,.error{padding:13px 15px;border-radius:9px;margin:16px 0}.warning{background:#fff8e6;border:1px solid #f1d58b}.ok{background:#eaf8ef;border:1px solid #a8dfb8}.error{background:#fff0f0;border:1px solid #eab3b3}
small{color:#64748b}@media(max-width:560px){body{padding:10px}main{padding:16px}}
</style>
</head>
<body><main>
<h1>Battle of the Paddles · Team Import</h1>
<p>This one-time importer creates the supplied Doubles categories, exact brackets, registered teams, and Round Robin fixtures. It does not randomize teams between brackets.</p>
<div class="summary">
<div class="tile"><b>2</b>Categories</div><div class="tile"><b>4</b>Brackets</div><div class="tile"><b>30</b>Doubles teams</div><div class="tile"><b>98</b>Round Robin matches</div>
</div>
<div class="group-grid">
<?php foreach ($groups as $categoryName => $brackets): foreach ($brackets as $letter => $teams): ?>
<section class="group"><h3><?=h($categoryName)?> · Bracket <?=h($letter)?></h3><ol>
<?php foreach ($teams as $pair): ?><li><?=h($pair[0])?> / <?=h($pair[1])?></li><?php endforeach; ?>
</ol></section>
<?php endforeach; endforeach; ?>
</div>
<?php if ($message): ?><div class="ok"><strong><?=h($message)?></strong><pre><?=h(json_encode($summary, JSON_PRETTY_PRINT|JSON_UNESCAPED_UNICODE))?></pre><p>Next: verify both categories in Players &amp; Teams and Brackets. The Round Robin fixtures have already been created in their assigned brackets. Do not click Generate Brackets again for these categories.</p></div><?php endif; ?>
<?php if ($error): ?><div class="error"><strong>Import stopped:</strong> <?=h($error)?></div><?php endif; ?>
<form method="post">
<input type="hidden" name="csrf_token" value="<?=h($token)?>"><input type="hidden" name="confirm_import" value="YES">
<label for="tournament_id">Select the Battle of the Paddles tournament</label>
<select name="tournament_id" id="tournament_id" required>
<option value="">Choose tournament...</option>
<?php foreach ($tournaments as $tour): ?><option value="<?=(int)$tour['tournament_id']?>" <?=((int)$tour['tournament_id']===$selectedTournamentId?'selected':'')?>><?=h($tour['tournament_name'])?> · ID <?=(int)$tour['tournament_id']?></option><?php endforeach; ?>
</select>
<div class="warning"><strong>Safety:</strong> Back up your database first. Import stops if either target category already contains matches, protecting existing scores and schedules. Existing exact team registrations are reused. All changes are committed together or rolled back if an error occurs.</div>
<label style="font-weight:normal"><input type="checkbox" required> I have backed up my database and confirm this is the correct tournament.</label>
<button type="submit">Import 30 Teams + 98 Matches</button>
</form>
<p><small>After successful import, remove <code>import_battle_of_paddles.php</code> from the server.</small></p>
</main></body></html>
