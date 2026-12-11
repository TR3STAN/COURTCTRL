<?php
session_start();
require_once __DIR__ . '/config/database.php';

function h($value): string {
    return htmlspecialchars((string)$value, ENT_QUOTES, 'UTF-8');
}
function bracketLetterForSheet($order): string {
    $order = max(1, (int)$order);
    $label = '';
    while ($order > 0) {
        $order--;
        $label = chr(65 + ($order % 26)) . $label;
        $order = intdiv($order, 26);
    }
    return $label;
}
function sheetBracketColor($order): string {
    $colors = ['#2563EB','#EA580C','#16A34A','#9333EA','#E11D48','#0891B2','#CA8A04','#4F46E5','#0F766E','#C2410C','#7C3AED','#BE185D','#0369A1','#65A30D','#A21CAF','#B45309','#0D9488','#DB2777','#475569','#4D7C0F'];
    return $colors[(max(1, (int)$order) - 1) % count($colors)];
}

$tournamentId = (int)($_GET['tournament_id'] ?? 0);
$categoryId = (int)($_GET['category_id'] ?? 0);
$gameDate = trim((string)($_GET['game_date'] ?? date('Y-m-d')));
$includeScheduled = (int)($_GET['scheduled'] ?? 1) === 1;
$eliminationStartRound = trim((string)($_GET['elimination_start_round'] ?? ''));
$eliminationStartSizes = ['round_of_16' => 16, 'quarterfinals' => 8, 'semifinals' => 4];
if (!isset($eliminationStartSizes[$eliminationStartRound])) $eliminationStartRound = '';

if (!$tournamentId) {
    http_response_code(400);
    exit('Please select a tournament from the Live Feed page.');
}

$baseSql = "SELECT m.match_id,m.category_id,m.bracket_id,m.round_name,m.match_number,
                   cat.category_name,b.bracket_name,b.bracket_order,
                   e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,
                   ms.tournament_day,ms.scheduled_start,ms.court_id,c.court_name,ms.schedule_order
            FROM matches m
            INNER JOIN categories cat ON cat.category_id=m.category_id
            LEFT JOIN brackets b ON b.bracket_id=m.bracket_id
            LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id
            LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id
            LEFT JOIN match_schedules ms ON ms.match_id=m.match_id
            LEFT JOIN courts c ON c.court_id=ms.court_id
            WHERE cat.tournament_id=?";
$params = [$tournamentId];

if ($categoryId > 0) {
    $baseSql .= " AND cat.category_id=?";
    $params[] = $categoryId;
}

$matchesById = [];
if ($includeScheduled) {
    $sql = $baseSql . " AND ms.match_id IS NOT NULL AND ms.tournament_day=? ORDER BY ms.schedule_order,c.court_name,m.match_number";
    $q = $pdo->prepare($sql);
    $q->execute(array_merge($params, [$gameDate]));
    foreach ($q->fetchAll() as $row) {
        $row['blank_names'] = false;
        $matchesById[(int)$row['match_id']] = $row;
    }
}

if ($eliminationStartRound !== '') {
    // Use existing matchups once the bracket exists, but only from the selected
    // starting round onward. Earlier rounds are deliberately omitted.
    $sql = $baseSql . " AND LOWER(m.round_name) NOT IN ('round robin','group stage') ORDER BY cat.category_name,b.bracket_order,m.match_number";
    $q = $pdo->prepare($sql);
    $q->execute($params);
    $eligibleByCategory = [];
    $startSize = $eliminationStartSizes[$eliminationStartRound];
    foreach ($q->fetchAll() as $row) {
        $round = strtolower(trim((string)$row['round_name']));
        if ($round === 'bronze match') {
            $eligibleByCategory[(int)$row['category_id']][] = $row;
            continue;
        }
        if (preg_match('/round of\s+(\d+)/i', (string)$row['round_name'], $roundSizeMatch)) {
            $roundSize = (int)$roundSizeMatch[1];
        } else {
            $roundSize = match ($round) {
                'quarterfinals' => 8,
                'semifinals' => 4,
                'final', 'finals' => 2,
                default => 0,
            };
        }
        if ($roundSize > 0 && $roundSize <= $startSize) {
            $eligibleByCategory[(int)$row['category_id']][] = $row;
        }
    }

    $categorySql = 'SELECT category_id,category_name FROM categories WHERE tournament_id=?';
    $categoryParams = [$tournamentId];
    if ($categoryId > 0) { $categorySql .= ' AND category_id=?'; $categoryParams[] = $categoryId; }
    $categorySql .= ' ORDER BY category_name';
    $categoryQuery = $pdo->prepare($categorySql);
    $categoryQuery->execute($categoryParams);
    $selectedCategories = $categoryQuery->fetchAll(PDO::FETCH_ASSOC);

    $templatesFromRound = match ($eliminationStartRound) {
        'round_of_16' => [['Round of 16', 8], ['Quarterfinals', 4], ['Semifinals', 2], ['Final', 1], ['Bronze Match', 1]],
        'quarterfinals' => [['Quarterfinals', 4], ['Semifinals', 2], ['Final', 1], ['Bronze Match', 1]],
        'semifinals' => [['Semifinals', 2], ['Final', 1], ['Bronze Match', 1]],
    };
    $virtualMatchId = -1;
    foreach ($selectedCategories as $category) {
        $categoryMatches = $eligibleByCategory[(int)$category['category_id']] ?? [];
        if ($categoryMatches) {
            foreach ($categoryMatches as $row) {
                $row['blank_names'] = false;
                $matchesById[(int)$row['match_id']] = $row;
            }
            continue;
        }

        // Before elimination matches are generated, build printable templates
        // from the chosen round's standard bracket size through Final/Bronze.
        $templateMatchNumber = 1;
        foreach ($templatesFromRound as [$roundName, $matchCount]) {
            for ($matchIndex = 0; $matchIndex < $matchCount; $matchIndex++) {
                $matchesById[$virtualMatchId] = [
                    'match_id' => $virtualMatchId--,
                    'category_id' => (int)$category['category_id'],
                    'bracket_id' => null,
                    'round_name' => $roundName,
                    'match_number' => $templateMatchNumber++,
                    'category_name' => (string)$category['category_name'],
                    'bracket_name' => 'Elimination',
                    'bracket_order' => 1,
                    'entry1_name' => null,
                    'entry2_name' => null,
                    'tournament_day' => null,
                    'scheduled_start' => null,
                    'court_id' => null,
                    'court_name' => null,
                    'schedule_order' => null,
                    'blank_names' => true,
                ];
            }
        }
    }
}

$matches = array_values($matchesById);

// Match the Schedule page's execution sequence exactly. schedule_order is
// the persisted rest-aware playing order (for example 1, 8, 4, 5, 3, ...),
// while matches.match_number is the stable human-facing label shown in
// Schedule and Scoring. Never sort by match_id or numerically by match_number.
// Round Robin / Group Stage sheets come first; all elimination sheets follow.
$stageRank = static function (array $match): int {
    $round = strtolower(trim((string)($match['round_name'] ?? '')));
    return in_array($round, ['round robin', 'group stage'], true) ? 0 : 1;
};
usort($matches, static function (array $a, array $b) use ($stageRank): int {
    $stageCompare = $stageRank($a) <=> $stageRank($b);
    if ($stageCompare !== 0) return $stageCompare;

    $categoryCompare = strcasecmp((string)($a['category_name'] ?? ''), (string)($b['category_name'] ?? ''));
    if ($categoryCompare !== 0) return $categoryCompare;

    $bracketCompare = ((int)($a['bracket_order'] ?? 0)) <=> ((int)($b['bracket_order'] ?? 0));
    if ($bracketCompare !== 0) return $bracketCompare;

    $dayCompare = strcmp((string)($a['tournament_day'] ?? ''), (string)($b['tournament_day'] ?? ''));
    if ($dayCompare !== 0) return $dayCompare;

    $timeCompare = strcmp((string)($a['scheduled_start'] ?? ''), (string)($b['scheduled_start'] ?? ''));
    if ($timeCompare !== 0) return $timeCompare;

    $sequenceCompare = ((int)($a['schedule_order'] ?? PHP_INT_MAX)) <=> ((int)($b['schedule_order'] ?? PHP_INT_MAX));
    if ($sequenceCompare !== 0) return $sequenceCompare;

    $courtCompare = strcasecmp((string)($a['court_name'] ?? ''), (string)($b['court_name'] ?? ''));
    if ($courtCompare !== 0) return $courtCompare;

    // A final deterministic tie-break only; it does not define playing order.
    return ((int)($a['match_number'] ?? 0)) <=> ((int)($b['match_number'] ?? 0));
});

$sheetRows = [];
$printedGameNumber = 1;
foreach ($matches as $match) {
    $sheetRows[] = [
        'match' => $match,
        // The blue indicator is the sheet's position in the printed playing
        // sequence (1, 2, 3...). Keep the match row and its players unchanged.
        'order_number' => $printedGameNumber++,
        'bracket_order' => (int)($match['bracket_order'] ?? 1),
        'blank_names' => !empty($match['blank_names'])
    ];
}
$tournamentNameQuery = $pdo->prepare("SELECT tournament_name FROM tournaments WHERE tournament_id=?");
$tournamentNameQuery->execute([$tournamentId]);
$tournamentName = (string)($tournamentNameQuery->fetchColumn() ?: 'Tournament');
?>
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>COURTCTRL_Score_Sheets_<?=h(preg_replace('/[^A-Za-z0-9_-]+/', '_', $tournamentName))?>_<?=h($gameDate)?></title>
<link rel="stylesheet" href="assets/css/style.css">
</head>
<body class="page-print-score-sheets">
<div class="toolbar">
  <div><strong>COURTCTRL · PRINTABLE SCORE SHEETS</strong><small><?=h($tournamentName)?> · <?=h($gameDate)?> · <?=count($sheetRows)?> sheet(s)</small></div>
  <div class="actions"><a class="back-btn" href="live_feed.php?tournament_id=<?=h($tournamentId)?>&amp;category_id=<?=h($categoryId)?>&amp;game_date=<?=h($gameDate)?>">Back to Live Feed</a><button class="print-btn" onclick="downloadScoreSheetsPdf()">Print / Save PDF</button></div>
</div>
<div class="page-note">Selected scheduled matches are printed for the chosen date. If an elimination start round was selected, its sheets and all later elimination rounds are included; before the bracket is generated, these are blank player templates. Each score sheet is 3 inches high. Three sheets are printed per page. Choose A4, Letter, or Legal paper in your print dialog; use Portrait, 100% / Actual size, and enable Background graphics for bracket colors.</div>
<?php if (!$sheetRows): ?>
<div class="empty-note">No score sheets matched your selected options. Return to Live Feed and choose scheduled matches or an elimination starting round.</div>
<?php else: ?>
<?php foreach (array_chunk($sheetRows, 3) as $pageSheets): ?>
<section class="sheet-page">
<?php foreach ($pageSheets as $sheet):
    $m = $sheet['match'];
    $order = $sheet['bracket_order'];
    $matchNumber = (int)$sheet['order_number'];
    $color = sheetBracketColor($order);
    $letter = bracketLetterForSheet($order);
    $bracketName = trim((string)($m['bracket_name'] ?? ''));
    if ($bracketName === '') $bracketName = 'Bracket ' . $letter;
    $player1 = $sheet['blank_names'] ? '' : (string)($m['entry1_name'] ?? '');
    $player2 = $sheet['blank_names'] ? '' : (string)($m['entry2_name'] ?? '');
    $roundName = trim((string)($m['round_name'] ?? 'Round Robin'));
    $stageLabel = stripos($roundName, 'round robin') !== false || strcasecmp($roundName, 'Group Stage') === 0 ? 'ROUND ROBIN' : strtoupper($roundName);
?>
<article class="score-sheet" style="--sheet-bracket-color:<?=$color?>">
  <header class="sheet-topline">
    <div class="sheet-identity">
      <div class="sheet-kicker">CATEGORY</div>
      <div class="sheet-category"><?=h($m['category_name'] ?? 'Category')?></div>
      <div class="sheet-bracket"><?=h($bracketName)?></div>
    </div>
    <div class="sheet-match-block">
      <span class="sheet-stage"><?=h($stageLabel)?></span>
      <span class="sheet-match-caption">GAME NO.</span>
      <strong class="sheet-match-indicator"><?=h($matchNumber > 0 ? $matchNumber : '—')?></strong>
    </div>
  </header>
  <div class="sheet-details">
    <span><b>COURT</b> <?=h($m['court_name'] ?: '________')?></span>
    <span><b>DATE</b> <?=h(date('M j, Y', strtotime($gameDate)))?></span>
    <span class="sheet-umpire"><b>UMPIRE</b><i></i></span>
  </div>
  <div class="sheet-matchup">
    <div class="sheet-team"><b>TEAM / PLAYER 1</b><span><?=h($player1)?></span></div>
    <div class="sheet-vs">VS</div>
    <div class="sheet-team"><b>TEAM / PLAYER 2</b><span><?=h($player2)?></span></div>
  </div>
  <div class="score-grid" aria-label="Point-by-point score recording grid">
    <div class="grid-cell header player-heading">PLAYER / TEAM</div>
    <?php for($point=1;$point<=15;$point++): ?><div class="grid-cell header"><?=$point?></div><?php endfor; ?>
    <div class="grid-cell player"><?=h($player1)?></div>
    <?php for($point=1;$point<=15;$point++): ?><div class="grid-cell point"></div><?php endfor; ?>
    <div class="grid-cell player"><?=h($player2)?></div>
    <?php for($point=1;$point<=15;$point++): ?><div class="grid-cell point"></div><?php endfor; ?>
  </div>
  <footer class="sheet-footer">
    <div class="winner-signature"><b>WINNER'S SIGNATURE</b><span></span></div>
    <div class="sheet-footer-note">COURTCTRL OFFICIAL SCORE SHEET · MATCH <?=h($matchNumber > 0 ? $matchNumber : '—')?></div>
  </footer>
</article>
<?php endforeach; ?>
</section>
<?php endforeach; ?>
<?php endif; ?>
<script>
function downloadScoreSheetsPdf() {
    // Use the browser print dialog so the organizer can choose paper size.
    window.print();
}
</script>
</body></html>
