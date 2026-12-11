<?php
session_start();
require_once __DIR__ . '/config/database.php';

function h($value) { return htmlspecialchars((string)$value, ENT_QUOTES, 'UTF-8'); }

$groups = array(
    'Mixed Doubles' => array(
    'A' => array(array('F01 Jay E Presga', 'F01 Cristal Jean B Mejia'), array('F02 Dearlie S Espera', 'F01 Gioshua Lance E Lee'), array('SF01 Ara Fatima P Tañamor', 'F01 Brandon L Acebedo'), array('F01 Kevin James C Edon', 'F01 Kristine A Montepio'), array('F02 Kathleen E Ybañez', 'F01 Iver Felix June D Paler'), array('SF03 Jayson B Bato', 'F01 Janna Marie Q Licudine')),
    'B' => array(array('F01 Maria Isabel Y Dumagan', 'F01 Vince Joshua M Gadayan'), array('F01 Glorence May Guillermo', 'F01 Czar Ian V Sustento'), array('F02 Regine R Villagonzalo', 'F01 Charlemagne N Leyson'), array('F01 Angelo P Pedrosa', 'F03 Jessanne D Angub'), array('F01 Francis Roy B Damaso', 'F01 Mary Bea E Cantomayor'), array('SF02 Lou-renz S Framil', 'F03 Miguelito E Ballesteros'))
),
    'Women\'s Double' => array(
    'A' => array(array('F03 Princess Cindy D Garcia', 'F01 Shella Mae L Maguad'), array('F01 Kiesha Kaye G Bullag', 'F01 Jessica Jane L Cura'), array('F02 Louise Gabrielle M Salcedo', 'F01 Michelle A Bernardo'), array('F02 Rogilyn B Pacleb', 'F01 Cherry Belle C Vergara'), array('SF01 Rechee R Dulay', 'F02 Jenyce Irenel S Ordaneza'), array('F03 Levy S Obera', 'F02 Elizabeth C Cahil')),
    'B' => array(array('F03 Clover May S Garcia', 'F02 Kathy V Arella'), array('F02 Florilie V Candol', 'F01 Angelica D Aguirre'), array('F02 Karen Mae M Pintac', 'F01 Katty Jade C Banang'), array('F02 Fecille B Amistoso', 'F01 Shelany P Evangelista'), array('F02 Angelie C Llenarez', 'F02 Krystel G Hernandez'), array('F03 Kathlene Mae S Omaña', 'F01 Bai Shara Januar A Tobias'))
),
    'Men\'s Double' => array(
    'A' => array(array('SF01 Jay D Calaque', 'F01 Wendell Jay Aniñon'), array('F03 Martin P Ursales', 'F01 Paul Nikko O Delim'), array('F03 Jolan Joyce L Dayen', 'F01 Julnine P Pondong'), array('SF02 Francis A Allaga', 'F03 Jonathan O Retuta'), array('F03 Miguel G Madrigal', 'F01 Louisse Vincent B Corotan'), array('SF03 Mark Philipps C Germin', 'SF02 Samad B Wahab Jr.')),
    'B' => array(array('F01 Jeric James O Jugarap', 'F01 Mark Owen V Acido'), array('F01 Ceprian Paul D Tolosa', 'F01 Xervinz R Derilon'), array('SF03 Daril H Legaste', 'SF02 Gilbert D Baluyot'), array('F01 Bersin M Cargo', 'F01 Chad D Dionglay'), array('F01 Rodrick John B Escarlan', 'F01 Jewel D Calaque'), array('SF03 Oliver John D Alfeche', 'F03 Charlemagne B Gabay'))
)
);
$token = $_SESSION['bfp_import_token'] ?? bin2hex(random_bytes(32));
$_SESSION['bfp_import_token'] = $token;
$tournaments = $pdo->query("SELECT tournament_id, tournament_name FROM tournaments ORDER BY created_at DESC, tournament_id DESC")->fetchAll(PDO::FETCH_ASSOC);
$selectedTournamentId = (int)($_POST['tournament_id'] ?? $_GET['tournament_id'] ?? 0);
$message = '';
$error = '';
$summary = null;

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    try {
        if (!hash_equals($_SESSION['bfp_import_token'] ?? '', (string)($_POST['csrf_token'] ?? ''))) {
            throw new RuntimeException('Security token expired. Refresh the page and try again.');
        }
        if (($_POST['confirm_import'] ?? '') !== 'YES') {
            throw new RuntimeException('Please confirm the import.');
        }

        $tournamentId = (int)($_POST['tournament_id'] ?? 0);
        if ($tournamentId < 1) {
            throw new RuntimeException('Select the BFP tournament.');
        }

        $tourQuery = $pdo->prepare('SELECT tournament_id, tournament_name FROM tournaments WHERE tournament_id = ?');
        $tourQuery->execute([$tournamentId]);
        $tournament = $tourQuery->fetch(PDO::FETCH_ASSOC);
        if (!$tournament) {
            throw new RuntimeException('The selected tournament was not found.');
        }
        if (stripos($tournament['tournament_name'], 'BFP') === false) {
            throw new RuntimeException('The selected tournament name does not contain "BFP". Please select the correct BFP tournament.');
        }

        $pdo->beginTransaction();

        $findCategory = $pdo->prepare('SELECT category_id, category_type FROM categories WHERE tournament_id = ? AND LOWER(TRIM(category_name)) = LOWER(?) LIMIT 1');
        $createCategory = $pdo->prepare("INSERT INTO categories(tournament_id, category_name, category_type, game_format) VALUES(?, ?, 'Doubles', 'Round Robin + Elimination')");
        $countMatches = $pdo->prepare('SELECT COUNT(*) FROM matches WHERE category_id = ?');
        $countEntries = $pdo->prepare("SELECT COUNT(*) FROM tournament_entries WHERE category_id = ? AND registration_status = 'Registered'");

        $findBracket = $pdo->prepare('SELECT bracket_id FROM brackets WHERE category_id = ? AND LOWER(TRIM(bracket_name)) = LOWER(?) LIMIT 1');
        $createBracket = $pdo->prepare('INSERT INTO brackets(category_id, bracket_name, bracket_order) VALUES(?, ?, ?)');

        $findEntry = $pdo->prepare('SELECT entry_id, team_id FROM tournament_entries WHERE category_id = ? AND LOWER(TRIM(entry_name)) = LOWER(?) LIMIT 1');
        $findPlayer = $pdo->prepare('SELECT player_id FROM players WHERE LOWER(TRIM(first_name)) = LOWER(?) AND LOWER(TRIM(last_name)) = LOWER(?) LIMIT 1');
        $createPlayer = $pdo->prepare('INSERT INTO players(first_name, last_name, gender, contact_number) VALUES(?, ?, NULL, NULL)');
        $findConflict = $pdo->prepare("
            SELECT te.entry_name
            FROM tournament_entries te
            JOIN team_members tm ON tm.team_id = te.team_id
            WHERE te.category_id = ?
              AND te.registration_status = 'Registered'
              AND tm.player_id IN (?, ?)
            LIMIT 1
        ");
        $createTeam = $pdo->prepare('INSERT INTO teams(team_name) VALUES(?)');
        $createMember = $pdo->prepare('INSERT INTO team_members(team_id, player_id) VALUES(?, ?)');
        $createEntry = $pdo->prepare("INSERT INTO tournament_entries(category_id, entry_type, team_id, entry_name, registration_status) VALUES(?, 'Team', ?, ?, 'Registered')");
        $createMatch = $pdo->prepare("INSERT INTO matches(category_id, bracket_id, round_name, match_number, entry1_id, entry2_id, match_status) VALUES(?, ?, 'Round Robin', ?, ?, ?, 'Pending')");

        $createdCategories = 0;
        $createdBrackets = 0;
        $createdPlayers = 0;
        $createdTeams = 0;
        $reusedEntries = 0;
        $createdMatches = 0;
        $categorySummary = [];

        foreach ($groups as $categoryName => $brackets) {
            $findCategory->execute([$tournamentId, $categoryName]);
            $category = $findCategory->fetch(PDO::FETCH_ASSOC);
            if (!$category) {
                $createCategory->execute([$tournamentId, $categoryName]);
                $categoryId = (int)$pdo->lastInsertId();
                $createdCategories++;
            } else {
                $categoryId = (int)$category['category_id'];
                if ($category['category_type'] !== 'Doubles') {
                    throw new RuntimeException("Category '{$categoryName}' already exists but is not configured as Doubles.");
                }
            }

            $countMatches->execute([$categoryId]);
            if ((int)$countMatches->fetchColumn() > 0) {
                throw new RuntimeException("Category '{$categoryName}' already has matches. Import stopped to protect its existing scores, brackets, and schedules.");
            }

            // Refuse to mix this image roster with unrelated existing registrations.
            $expectedNames = [];
            foreach ($brackets as $letter => $teams) {
                foreach ($teams as $pair) {
                    $expectedNames[] = $pair[0] . ' / ' . $pair[1];
                }
            }
            $existingEntriesQuery = $pdo->prepare("SELECT entry_name FROM tournament_entries WHERE category_id = ? AND registration_status = 'Registered'");
            $existingEntriesQuery->execute([$categoryId]);
            $existingEntryNames = $existingEntriesQuery->fetchAll(PDO::FETCH_COLUMN);
            $expectedLookup = array_fill_keys(array_map('mb_strtolower', $expectedNames), true);
            foreach ($existingEntryNames as $existingEntryName) {
                if (!isset($expectedLookup[mb_strtolower(trim((string)$existingEntryName))])) {
                    throw new RuntimeException("Category '{$categoryName}' already contains a team not listed in this BFP roster ('{$existingEntryName}'). Import stopped to avoid mixing rosters.");
                }
            }
            if (count($existingEntryNames) > count($expectedNames)) {
                throw new RuntimeException("Category '{$categoryName}' contains more registered entries than this BFP roster. Import stopped to avoid mixing rosters.");
            }

            $matchNumber = 0;
            $categorySummary[$categoryName] = [];

            foreach ($brackets as $letter => $teams) {
                $bracketName = 'Bracket ' . $letter;
                $bracketOrder = ($letter === 'A') ? 1 : 2;
                $findBracket->execute([$categoryId, $bracketName]);
                $bracketId = $findBracket->fetchColumn();
                if (!$bracketId) {
                    $createBracket->execute([$categoryId, $bracketName, $bracketOrder]);
                    $bracketId = (int)$pdo->lastInsertId();
                    $createdBrackets++;
                } else {
                    $bracketId = (int)$bracketId;
                }

                $entryIds = [];
                foreach ($teams as $pair) {
                    [$playerOneName, $playerTwoName] = $pair;
                    $entryName = $playerOneName . ' / ' . $playerTwoName;

                    $findEntry->execute([$categoryId, $entryName]);
                    $existingEntry = $findEntry->fetch(PDO::FETCH_ASSOC);
                    if ($existingEntry) {
                        $entryIds[] = (int)$existingEntry['entry_id'];
                        $reusedEntries++;
                        continue;
                    }

                    $playerIds = [];
                    foreach ([$playerOneName, $playerTwoName] as $fullName) {
                        $parts = preg_split('/\s+/', trim($fullName));
                        $lastName = array_pop($parts);
                        $firstName = trim(implode(' ', $parts));
                        if ($firstName === '' || $lastName === '') {
                            throw new RuntimeException("Could not separate the code/name safely for '{$fullName}'.");
                        }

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

                    $findConflict->execute([$categoryId, $playerIds[0], $playerIds[1]]);
                    $conflict = $findConflict->fetchColumn();
                    if ($conflict) {
                        throw new RuntimeException("Cannot register '{$entryName}': one or both players already appear in another registered team in '{$categoryName}' as '{$conflict}'.");
                    }

                    $createTeam->execute([$entryName]);
                    $teamId = (int)$pdo->lastInsertId();
                    $createMember->execute([$teamId, $playerIds[0]]);
                    $createMember->execute([$teamId, $playerIds[1]]);
                    $createEntry->execute([$categoryId, $teamId, $entryName]);
                    $entryIds[] = (int)$pdo->lastInsertId();
                    $createdTeams++;
                }

                // Six teams per bracket: create the 15 Round Robin fixtures.
                $teamCount = count($entryIds);
                if ($teamCount !== 6) {
                    throw new RuntimeException("{$categoryName} {$bracketName} must contain exactly 6 teams; found {$teamCount}.");
                }
                for ($i = 0; $i < $teamCount; $i++) {
                    for ($j = $i + 1; $j < $teamCount; $j++) {
                        $matchNumber++;
                        $createMatch->execute([$categoryId, $bracketId, $matchNumber, $entryIds[$i], $entryIds[$j]]);
                        $createdMatches++;
                    }
                }
                $categorySummary[$categoryName][$bracketName] = [
                    'teams' => $teamCount,
                    'round_robin_matches' => 15
                ];
            }
        }

        $pdo->commit();
        $summary = [
            'tournament' => $tournament['tournament_name'],
            'categories_created' => $createdCategories,
            'brackets_created' => $createdBrackets,
            'new_player_records' => $createdPlayers,
            'new_teams' => $createdTeams,
            'existing_entries_reused' => $reusedEntries,
            'round_robin_matches_created' => $createdMatches,
            'groups' => $categorySummary
        ];
        $message = 'BFP roster imported successfully. Verify the categories and brackets before scheduling.';
    } catch (Throwable $exception) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        $error = $exception->getMessage();
    }
}
?>
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BFP Tournament · Roster Import</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:26px;background:#f2f5fa;color:#172b4d;font:15px/1.5 Arial,sans-serif}
main{max-width:1100px;margin:auto;background:#fff;border:1px solid #dce5f1;border-radius:14px;padding:25px;box-shadow:0 8px 28px #17345d12}
h1{margin:0 0 6px;color:#10264b}p{color:#53647d}.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:10px;margin:20px 0}
.tile{padding:14px;border:1px solid #dce5f1;border-radius:10px;background:#f7f9fc}.tile b{display:block;font-size:25px;color:#0f9f78}
.groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}
.group{border:1px solid #dce5f1;border-radius:10px;padding:14px}.group h3{margin:0 0 8px;color:#10264b}.group ol{margin:0;padding-left:23px}.group li{padding:3px 0}
label{display:block;margin:16px 0 6px;font-weight:bold}select{width:100%;max-width:560px;padding:11px;border:1px solid #bdcadd;border-radius:8px;background:#fff}
button{margin-top:18px;background:#0f896c;color:#fff;border:0;border-radius:8px;padding:12px 18px;font-weight:bold;cursor:pointer}
.warning,.ok,.error{padding:13px 15px;border-radius:9px;margin:16px 0}.warning{background:#fff8e6;border:1px solid #f1d58b}.ok{background:#eaf8ef;border:1px solid #a8dfb8}.error{background:#fff0f0;border:1px solid #eab3b3}
small{color:#64748b}@media(max-width:560px){body{padding:10px}main{padding:15px}}
</style>
</head>
<body><main>
<h1>BFP Tournament · Roster Import</h1>
<p>Review the exact teams and bracket assignments transcribed from your roster image. Player codes (F01, F02, F03, SF01, SF02, SF03) are preserved as part of each player's name.</p>
<div class="summary">
<div class="tile"><b>3</b>Categories</div>
<div class="tile"><b>6</b>Brackets</div>
<div class="tile"><b>36</b>Doubles teams</div>
<div class="tile"><b>72</b>Player slots</div>
<div class="tile"><b>90</b>Round Robin matches</div>
</div>
<div class="groups">
<?php foreach ($groups as $categoryName => $brackets): foreach ($brackets as $letter => $teams): ?>
<section class="group"><h3><?=h($categoryName)?> · Bracket <?=h($letter)?></h3><ol>
<?php foreach ($teams as $pair): ?><li><?=h($pair[0])?> / <?=h($pair[1])?></li><?php endforeach; ?>
</ol></section>
<?php endforeach; endforeach; ?>
</div>
<?php if ($message): ?>
<div class="ok"><strong><?=h($message)?></strong><pre><?=h(json_encode($summary, JSON_PRETTY_PRINT|JSON_UNESCAPED_UNICODE))?></pre>
<p>Next: verify all six brackets in Players &amp; Teams and Brackets. The Round Robin fixtures have been created. Do not click Generate Brackets again for these three categories.</p></div>
<?php endif; ?>
<?php if ($error): ?><div class="error"><strong>Import stopped:</strong> <?=h($error)?></div><?php endif; ?>
<form method="post">
<input type="hidden" name="csrf_token" value="<?=h($token)?>">
<input type="hidden" name="confirm_import" value="YES">
<label for="tournament_id">Select the BFP tournament</label>
<select name="tournament_id" id="tournament_id" required>
<option value="">Choose BFP tournament...</option>
<?php foreach ($tournaments as $tour): ?>
<option value="<?=(int)$tour['tournament_id']?>" <?=((int)$tour['tournament_id']===$selectedTournamentId?'selected':'')?>><?=h($tour['tournament_name'])?> · ID <?=(int)$tour['tournament_id']?></option>
<?php endforeach; ?>
</select>
<div class="warning"><strong>Database safety:</strong> Export a database backup first. The importer stops if any target category already has matches. It also stops if there are more registered entries than the supplied roster. All changes run in one transaction and roll back together if an error occurs.</div>
<label style="font-weight:normal"><input type="checkbox" required> I have backed up the database and confirm this is the correct BFP tournament.</label>
<button type="submit">Import BFP roster and 90 Round Robin matches</button>
</form>
<p><small>After a successful import, remove <code>import_bfp_roster.php</code> from the server.</small></p>
</main></body></html>
