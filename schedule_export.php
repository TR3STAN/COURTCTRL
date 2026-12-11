<?php
// COURTCTRL combined schedule export in the approved BFP workbook layout.
require_once __DIR__ . '/config/database.php';

$tournamentId = (int)($_REQUEST['tournament_id'] ?? 0);
$preferredCategoryId = (int)($_REQUEST['category_id'] ?? 0);
if ($tournamentId < 1) { http_response_code(400); exit('A valid tournament is required.'); }

$tourStmt = $pdo->prepare('SELECT tournament_id, tournament_name, start_date FROM tournaments WHERE tournament_id = ?');
$tourStmt->execute([$tournamentId]);
$tournament = $tourStmt->fetch(PDO::FETCH_ASSOC);
if (!$tournament) { http_response_code(404); exit('Tournament not found.'); }

function esc($v): string { return htmlspecialchars((string)$v, ENT_QUOTES, 'UTF-8'); }

$catStmt = $pdo->prepare("
 SELECT cat.category_id, cat.category_name, COUNT(DISTINCT ms.schedule_id) scheduled_count
 FROM categories cat
 JOIN matches m ON m.category_id=cat.category_id
 JOIN match_schedules ms ON ms.match_id=m.match_id
 WHERE cat.tournament_id=?
 GROUP BY cat.category_id, cat.category_name
 ORDER BY cat.category_name
");
$catStmt->execute([$tournamentId]);
$categories = $catStmt->fetchAll(PDO::FETCH_ASSOC);
if ($preferredCategoryId > 0) {
    $categories = array_values(array_filter($categories, static fn($r)=>(int)$r['category_id']===$preferredCategoryId));
}
$validCatIds = array_map(static fn($r)=>(int)$r['category_id'], $categories);

$comboStmt = $pdo->prepare("
 SELECT DISTINCT c.court_id, c.court_name, cat.category_id, cat.category_name,
        m.bracket_id, COALESCE(b.bracket_name, 'Main bracket') bracket_name,
        COALESCE(b.bracket_order, 0) bracket_order
 FROM match_schedules ms
 JOIN matches m ON m.match_id=ms.match_id
 JOIN categories cat ON cat.category_id=m.category_id
 JOIN courts c ON c.court_id=ms.court_id
 LEFT JOIN brackets b ON b.bracket_id=m.bracket_id
 WHERE cat.tournament_id=?
 ORDER BY c.court_name, cat.category_name, bracket_order, bracket_name
");
$comboStmt->execute([$tournamentId]);
$combos = $comboStmt->fetchAll(PDO::FETCH_ASSOC);
if ($preferredCategoryId > 0) {
    $combos = array_values(array_filter($combos, static fn($r)=>(int)$r['category_id']===$preferredCategoryId));
}
$courts = [];
foreach ($combos as $combo) {
    $cid=(int)$combo['court_id'];
    $token=(int)$combo['category_id'].':'.(int)$combo['bracket_id'];
    $courts[$cid]['name']=$combo['court_name'];
    $courts[$cid]['items'][$token]=$combo;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST' || !isset($_POST['export_confirm'])) {
?>
<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Export Tournament Schedule · COURTCTRL</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:24px;background:#f2f5fa;color:#172b4d;font:14px/1.5 Arial,sans-serif}.wrap{max-width:1000px;margin:auto;background:#fff;border:1px solid #dce5f1;border-radius:14px;padding:24px}h1,h2{color:#10264b;margin-top:0}.muted{color:#64748b}.panel{border:1px solid #d8e2ef;border-radius:10px;padding:16px;margin:16px 0}.timing{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.timing label{display:flex;flex-direction:column;gap:6px;font-weight:bold}.timing input{padding:10px;border:1px solid #cbd5e1;border-radius:7px;font:inherit}.note{padding:10px 12px;border-radius:8px;background:#fff7ed;border:1px solid #fdba74;color:#9a3412;margin-top:12px}.list{display:flex;flex-direction:column;gap:7px;margin-top:10px}.item{display:flex;align-items:center;gap:10px;border:1px solid #dbe4ef;border-radius:8px;padding:9px;background:#fff}.item .num{background:#2563eb;color:white;border-radius:50%;width:25px;height:25px;display:grid;place-items:center;font-weight:bold}.item .label{flex:1;font-weight:bold}.moves button{border:1px solid #cbd5e1;background:#f8fafc;border-radius:6px;padding:5px 9px;cursor:pointer}.moves button:disabled{opacity:.3}.court{margin-top:18px}.court h3{margin:0;color:#10264b}.primary{background:#0f9f78;color:white;border:0;border-radius:8px;padding:12px 18px;font-weight:bold;cursor:pointer}.secondary{display:inline-block;background:#e9eef6;color:#17345d;border-radius:8px;padding:12px 18px;text-decoration:none;font-weight:bold}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:20px}@media(max-width:650px){body{padding:10px}.wrap{padding:15px}.timing{grid-template-columns:1fr}}
</style></head><body><main class="wrap">
<h1>Export Combined Court Schedule</h1><div class="muted"><?=esc($tournament['tournament_name'])?></div>
<div class="panel"><strong>Approved workbook layout</strong><p class="muted">Date and time appear once in columns A–B. Each court has a side-by-side block with CATEGORY, BRACKET, MATCH #, NAME OF PLAYERS, and Round. One row is one time slot across all courts.</p></div>
<form method="post" id="exportForm">
<input type="hidden" name="tournament_id" value="<?=$tournamentId?>"><input type="hidden" name="category_id" value="<?=$preferredCategoryId?>"><input type="hidden" name="export_confirm" value="1">
<section class="panel"><h2>Event Date &amp; Match Timing <span class="muted">(Optional)</span></h2>
<p class="muted">Enter all three values to generate a shared time slot for every row. If left blank, saved match dates and times are used where possible. Missing values are highlighted in the workbook; export is still allowed.</p>
<div class="timing">
<label>Event date<input type="date" name="event_date" value="<?=esc($_POST['event_date']??'')?>"></label>
<label>First game start time<input type="time" name="event_start_time" value="<?=esc($_POST['event_start_time']??'')?>"></label>
<label>Game-time interval (minutes)<input type="number" name="game_interval" min="1" max="240" placeholder="e.g. 15" value="<?=esc($_POST['game_interval']??'')?>"></label>
</div><div class="note">When all three are provided, every court starts its first row at the selected time and each following row advances by the selected interval. This is a planned time slot, not a guaranteed match duration.</div>
</section>
<section class="panel"><h2>Category sequence</h2><p class="muted">This controls the broad category priority. You can then fine-tune the bracket order separately for each court below.</p>
<div class="list sortable" id="categoryList">
<?php foreach($categories as $cat): ?><div class="item" data-id="<?=(int)$cat['category_id']?>"><span class="num"></span><span class="label"><?=esc($cat['category_name'])?> <small class="muted">(<?=(int)$cat['scheduled_count']?> matches)</small></span><span class="moves"><button type="button" class="up">↑</button> <button type="button" class="down">↓</button></span></div><?php endforeach;?>
</div></section>
<?php foreach($courts as $courtId=>$court): ?>
<section class="panel court"><h2><?=esc($court['name'])?> — Bracket sequence</h2><p class="muted">Matches are exported in this order on this court. Each bracket finishes before the next bracket begins.</p>
<div class="list sortable courtList" data-court="<?=$courtId?>">
<?php foreach($court['items'] as $token=>$item): ?><div class="item" data-token="<?=esc($token)?>"><span class="num"></span><span class="label"><?=esc($item['category_name'])?> · <?=esc($item['bracket_name'])?></span><span class="moves"><button type="button" class="up">↑</button> <button type="button" class="down">↓</button></span></div><?php endforeach;?>
</div></section>
<?php endforeach;?>
<div class="actions"><button class="primary" type="submit">Generate Excel Schedule</button><a class="secondary" href="schedule.php?tournament_id=<?=$tournamentId?>">Back to Schedule</a></div>
</form>
<script>
(function(){
function refresh(list){[...list.children].forEach((el,i)=>{el.querySelector('.num').textContent=i+1;el.querySelector('.up').disabled=i===0;el.querySelector('.down').disabled=i===list.children.length-1;});}
document.querySelectorAll('.sortable').forEach(list=>{list.addEventListener('click',e=>{const el=e.target.closest('.item');if(!el)return;if(e.target.classList.contains('up')&&el.previousElementSibling)list.insertBefore(el,el.previousElementSibling);if(e.target.classList.contains('down')&&el.nextElementSibling)list.insertBefore(el.nextElementSibling,el);refresh(list);});refresh(list);});
document.getElementById('exportForm').addEventListener('submit',()=>{const cat=document.getElementById('categoryList');[...cat.children].forEach((el,i)=>{const h=document.createElement('input');h.type='hidden';h.name='category_sequence[]';h.value=el.dataset.id;document.getElementById('exportForm').appendChild(h);});document.querySelectorAll('.courtList').forEach(list=>{[...list.children].forEach(el=>{const h=document.createElement('input');h.type='hidden';h.name='court_bracket_sequence['+list.dataset.court+'][]';h.value=el.dataset.token;document.getElementById('exportForm').appendChild(h);});});});
})();
</script></main></body></html>
<?php
exit;
}

$categorySequence=$_POST['category_sequence']??[];
if(!is_array($categorySequence)||!$categorySequence){http_response_code(400);exit('No category sequence was submitted.');}
$categorySequence=array_values(array_unique(array_filter(array_map('intval',$categorySequence),fn($id)=>in_array($id,$validCatIds,true))));
if(!$categorySequence){http_response_code(400);exit('No valid categories selected.');}
$catPriority=array_flip($categorySequence);

$eventDate=trim((string)($_POST['event_date']??''));
$startTime=trim((string)($_POST['event_start_time']??''));
$interval=trim((string)($_POST['game_interval']??''));
if($eventDate!=='' && (!DateTime::createFromFormat('!Y-m-d',$eventDate) || DateTime::createFromFormat('!Y-m-d',$eventDate)->format('Y-m-d')!==$eventDate)){http_response_code(400);exit('Invalid event date.');}
if($startTime!=='' && !preg_match('/^(?:[01]\d|2[0-3]):[0-5]\d$/',$startTime)){http_response_code(400);exit('Invalid start time.');}
if($interval!=='' && (!ctype_digit($interval)||(int)$interval<1||(int)$interval>240)){http_response_code(400);exit('Game interval must be between 1 and 240 minutes.');}
$autoTiming=($startTime!=='' && $interval!=='');

$postedCourtSeq=$_POST['court_bracket_sequence']??[];
$courtPriority=[];
foreach($postedCourtSeq as $courtId=>$tokens){if(!is_array($tokens))continue;$courtPriority[(int)$courtId]=array_flip(array_values(array_unique(array_map('strval',$tokens))));}

$sql="SELECT cat.category_id,cat.category_name,ms.tournament_day,t.start_date,ms.scheduled_start,ms.schedule_order,c.court_id,c.court_name,m.bracket_id,COALESCE(b.bracket_name,'Main bracket') bracket_name,COALESCE(b.bracket_order,0) bracket_order,m.match_number,m.round_name,e1.entry_name entry1_name,e2.entry_name entry2_name
FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id JOIN tournaments t ON t.tournament_id=cat.tournament_id JOIN courts c ON c.court_id=ms.court_id LEFT JOIN brackets b ON b.bracket_id=m.bracket_id LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id WHERE cat.tournament_id=? AND cat.category_id IN (".implode(',',array_fill(0,count($categorySequence),'?')).")";
$stmt=$pdo->prepare($sql);$stmt->execute(array_merge([$tournamentId],$categorySequence));$rows=$stmt->fetchAll(PDO::FETCH_ASSOC);
if(!$rows){http_response_code(404);exit('No scheduled matches found.');}

$dayKey=static function($r){$raw=trim((string)($r['tournament_day']??''));if(preg_match('/^\d{4}-\d{2}-\d{2}$/',$raw))return $raw;if(is_numeric($raw)&&!empty($r['start_date']))return date('Y-m-d',strtotime($r['start_date'].' +'.max(0,(int)$raw-1).' days'));return !empty($r['start_date'])?date('Y-m-d',strtotime($r['start_date'])):'';};
$validCourtTokens=[];
foreach($rows as $r){$cid=(int)$r['court_id'];$validCourtTokens[$cid][(int)$r['category_id'].':'.(int)$r['bracket_id']]=true;}
foreach($rows as &$r){$cid=(int)$r['court_id'];$token=(int)$r['category_id'].':'.(int)$r['bracket_id'];$r['_court_priority']=$courtPriority[$cid][$token]??PHP_INT_MAX;$r['_cat_priority']=$catPriority[(int)$r['category_id']]??PHP_INT_MAX;}unset($r);
usort($rows,static function($a,$b)use($dayKey){$d=strcmp($dayKey($a),$dayKey($b));if($d)return $d;$c=strnatcasecmp($a['court_name'],$b['court_name']);if($c)return $c;if($a['_court_priority']!==$b['_court_priority'])return $a['_court_priority']<=>$b['_court_priority'];if($a['_cat_priority']!==$b['_cat_priority'])return $a['_cat_priority']<=>$b['_cat_priority'];$s=((int)$a['schedule_order'])<=>((int)$b['schedule_order']);if($s)return $s;return ((int)$a['match_number'])<=>((int)$b['match_number']);});

require_once __DIR__.'/vendor/autoload.php';
use PhpOffice\PhpSpreadsheet\Spreadsheet;use PhpOffice\PhpSpreadsheet\Writer\Xlsx;use PhpOffice\PhpSpreadsheet\Style\Fill;use PhpOffice\PhpSpreadsheet\Style\Alignment;use PhpOffice\PhpSpreadsheet\Style\Border;use PhpOffice\PhpSpreadsheet\Worksheet\PageSetup;use PhpOffice\PhpSpreadsheet\Cell\Coordinate;

$groups=[];
foreach($rows as $r){$d=$eventDate!==''?$eventDate:$dayKey($r);$groups[$d?:'Unspecified date'][(int)$r['court_id']]['name']=$r['court_name'];$groups[$d?:'Unspecified date'][(int)$r['court_id']]['rows'][]=$r;}
$courtNames=[];foreach($rows as $r)$courtNames[(int)$r['court_id']]=$r['court_name'];uasort($courtNames,'strnatcasecmp');
$categoryPalette=['FFFF66CC','FF00B0F0','FF92D050','FFFFC000','FFB4A7D6','FFFF9966','FF76A5AF','FFE06666','FFA4C2F4','FFD5A6BD','FFB6D7A8','FFF6B26B'];
$catColor=[];$uniqueCats=[];foreach($rows as $r)$uniqueCats[(int)$r['category_id']]=$r['category_name'];asort($uniqueCats,SORT_NATURAL|SORT_FLAG_CASE);$ix=0;foreach($uniqueCats as $id=>$name){$catColor[$id]=$categoryPalette[$ix++%count($categoryPalette)];}

$book=new Spreadsheet();$book->removeSheetByIndex(0);$sheetNo=0;
foreach($groups as $dateKey=>$courtGroups){
    $sheet=$book->createSheet();$sheetNo++;$title=$dateKey&&strtotime($dateKey)?date('M d',strtotime($dateKey)):'Schedule';$title=preg_replace('/[\\\\\/?*\[\]:]/','',$title);$sheet->setTitle(substr($title,0,31)?:'Schedule');
    $courtIds=array_keys($courtGroups);usort($courtIds,static fn($a,$b)=>strnatcasecmp($courtNames[$a]??'', $courtNames[$b]??''));
    $blockStart=3;$courtRows=[];
    foreach($courtIds as $courtId){$courtRows[$courtId]=$courtGroups[$courtId]['rows']??[];}
    $maxRows=0;foreach($courtRows as $list)$maxRows=max($maxRows,count($list));
    $lastCol=2+(5*count($courtIds));
    $sheet->setCellValue('A1','');$sheet->setCellValue('B1','');
    $sheet->getColumnDimension('A')->setWidth(13);$sheet->getColumnDimension('B')->setWidth(13);
    $headers=['CATEGORY','BRACKET','MATCH #','NAME OF PLAYERS','Round'];$widths=[19,14,12,45,15];
    foreach($courtIds as $idx=>$courtId){
        $start=3+($idx*5);$end=$start+4;$startL=Coordinate::stringFromColumnIndex($start);$endL=Coordinate::stringFromColumnIndex($end);
        $sheet->mergeCells($startL.'1:'.$endL.'1');$sheet->setCellValue($startL.'1',strtoupper($courtNames[$courtId]));
        $courtHeaderColors=['FF0070C0','FFFFC000','FF70AD47','FF8064A2','FFED7D31','FF5B9BD5'];
        $sheet->getStyle($startL.'1:'.$endL.'1')->applyFromArray(['font'=>['bold'=>true,'size'=>11,'color'=>['argb'=>'FF1F1F1F']],'fill'=>['fillType'=>Fill::FILL_SOLID,'startColor'=>['argb'=>$courtHeaderColors[$idx%count($courtHeaderColors)]]],'alignment'=>['horizontal'=>Alignment::HORIZONTAL_CENTER,'vertical'=>Alignment::VERTICAL_CENTER],'borders'=>['allBorders'=>['borderStyle'=>Border::BORDER_THIN,'color'=>['argb'=>'FF808080']]]]);
        foreach($headers as $h=>$label){$col=Coordinate::stringFromColumnIndex($start+$h);$sheet->setCellValue($col.'2',$label);$sheet->getColumnDimension($col)->setWidth($widths[$h]);}
        $sheet->getStyle($startL.'2:'.$endL.'2')->applyFromArray(['font'=>['bold'=>true,'size'=>9],'fill'=>['fillType'=>Fill::FILL_SOLID,'startColor'=>['argb'=>'FFF2F2F2']],'alignment'=>['horizontal'=>Alignment::HORIZONTAL_CENTER,'vertical'=>Alignment::VERTICAL_CENTER,'wrapText'=>true],'borders'=>['allBorders'=>['borderStyle'=>Border::BORDER_THIN,'color'=>['argb'=>'FFBFBFBF']]]]);
    }
    $sheet->setCellValue('A2','DATE');$sheet->setCellValue('B2','TIME');
    $sheet->getStyle('A2:B2')->applyFromArray(['font'=>['bold'=>true,'size'=>9],'fill'=>['fillType'=>Fill::FILL_SOLID,'startColor'=>['argb'=>'FFF2F2F2']],'alignment'=>['horizontal'=>Alignment::HORIZONTAL_CENTER,'vertical'=>Alignment::VERTICAL_CENTER],'borders'=>['allBorders'=>['borderStyle'=>Border::BORDER_THIN,'color'=>['argb'=>'FFBFBFBF']]]]);
    $sheet->getRowDimension(1)->setRowHeight(22);$sheet->getRowDimension(2)->setRowHeight(25);
    for($ri=0;$ri<$maxRows;$ri++){
        $excelRow=$ri+3;$dates=[];$times=[];
        foreach($courtIds as $courtId){$match=$courtRows[$courtId][$ri]??null;if(!$match)continue;$md=$dayKey($match);if($md!=='')$dates[]=$md;$mt=trim((string)($match['scheduled_start']??''));if($mt!==''&&$mt!=='00:00:00')$times[]=date('H:i',strtotime($mt));}
        $dateValue=$eventDate!==''?$eventDate:(count(array_unique($dates))===1?$dates[0]:'');
        $timeValue='';
        if($autoTiming){$mins=((int)substr($startTime,0,2))*60+(int)substr($startTime,3,2)+$ri*(int)$interval;$dayOff=intdiv($mins,1440);$mins%=1440;$timeValue=sprintf('%02d:%02d',$mins/60,$mins%60);if($dayOff>0&&$dateValue!=='')$dateValue=date('Y-m-d',strtotime($dateValue.' +'.$dayOff.' days'));}
        elseif(count(array_unique($times))===1&&$times){$timeValue=$times[0];}
        $dateText=$dateValue!==''?date('d/m/Y',strtotime($dateValue)):'';
        $sheet->setCellValue('A'.$excelRow,$dateText);$sheet->setCellValue('B'.$excelRow,$timeValue!==''?date('g:i A',strtotime($timeValue)):'');
        $sheet->getStyle('A'.$excelRow.':B'.$excelRow)->applyFromArray(['alignment'=>['horizontal'=>Alignment::HORIZONTAL_CENTER,'vertical'=>Alignment::VERTICAL_CENTER],'borders'=>['allBorders'=>['borderStyle'=>Border::BORDER_THIN,'color'=>['argb'=>'FFD0D0D0']]]]);
        if($dateText==='')$sheet->getStyle('A'.$excelRow)->getFill()->setFillType(Fill::FILL_SOLID)->getStartColor()->setARGB('FFFFE0B2');
        if($timeValue==='')$sheet->getStyle('B'.$excelRow)->getFill()->setFillType(Fill::FILL_SOLID)->getStartColor()->setARGB('FFFFE0B2');
        else $sheet->getStyle('B'.$excelRow)->getFill()->setFillType(Fill::FILL_SOLID)->getStartColor()->setARGB('FFFFFF00');
        foreach($courtIds as $idx=>$courtId){
            $match=$courtRows[$courtId][$ri]??null;if(!$match)continue;$start=3+($idx*5);
            $catId=(int)$match['category_id'];$bracket=$match['bracket_name'];$entry1=$match['entry1_name']?:'TBD / BYE';$entry2=$match['entry2_name']?:'TBD / BYE';
            $vals=[$match['category_name'],$bracket,'Match '.(int)$match['match_number'],$entry1."\nvs\n".$entry2,$match['round_name']];
            foreach($vals as $j=>$val)$sheet->setCellValue(Coordinate::stringFromColumnIndex($start+$j).$excelRow,$val);
            $sL=Coordinate::stringFromColumnIndex($start);$eL=Coordinate::stringFromColumnIndex($start+4);
            $sheet->getStyle($sL.$excelRow.':'.$eL.$excelRow)->applyFromArray(['font'=>['size'=>9],'alignment'=>['vertical'=>Alignment::VERTICAL_CENTER,'wrapText'=>true],'borders'=>['allBorders'=>['borderStyle'=>Border::BORDER_THIN,'color'=>['argb'=>'FFD0D0D0']]]]);
            $sheet->getStyle($sL.$excelRow)->getFill()->setFillType(Fill::FILL_SOLID)->getStartColor()->setARGB($catColor[$catId]);
            $sheet->getStyle($sL.$excelRow)->getFont()->setBold(true);
            $sheet->getStyle(Coordinate::stringFromColumnIndex($start+3).$excelRow)->getFont()->setBold(true);
        }
        $sheet->getRowDimension($excelRow)->setRowHeight(42);
    }
    $sheet->freezePane('C3');
    $sheet->getPageSetup()->setOrientation(PageSetup::ORIENTATION_LANDSCAPE)->setPaperSize(PageSetup::PAPERSIZE_A3)->setFitToWidth(1)->setFitToHeight(0);$sheet->getPageSetup()->setFitToPage(true);
    $sheet->getPageMargins()->setLeft(.15)->setRight(.15)->setTop(.25)->setBottom(.25);
}
$book->setActiveSheetIndex(0);
$filename='courtctrl_match_schedule_'.date('Ymd_His').'.xlsx';
header('Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');header('Content-Disposition: attachment; filename="'.$filename.'"');header('Cache-Control: max-age=0');
$writer=new Xlsx($book);$writer->save('php://output');exit;
