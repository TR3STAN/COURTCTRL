const ExcelJS = require('exceljs');
const { positiveInt } = require('./helpers');

const palette = ['FFFF66CC','FF00B0F0','FF92D050','FFFFC000','FFB4A7D6','FFFF9966','FF76A5AF','FFE06666','FFA4C2F4','FFD5A6BD','FFB6D7A8','FFF6B26B'];
const courtColors = ['FF0070C0','FFFFC000','FF70AD47','FF8064A2','FFED7D31','FF5B9BD5'];
const border = { style: 'thin', color: { argb: 'FFD0D0D0' } };

async function loadExportChoices(pool, tournamentId, preferredCategoryId) {
  const [[tournament]] = await pool.execute('SELECT tournament_id,tournament_name,start_date FROM tournaments WHERE tournament_id=?', [tournamentId]);
  if (!tournament) return { tournament: null, categories: [], courts: [] };
  let [categories] = await pool.execute(`SELECT cat.category_id,cat.category_name,COUNT(DISTINCT ms.schedule_id) AS scheduled_count FROM categories cat JOIN matches m ON m.category_id=cat.category_id JOIN match_schedules ms ON ms.match_id=m.match_id WHERE cat.tournament_id=? GROUP BY cat.category_id,cat.category_name ORDER BY cat.category_name`, [tournamentId]);
  if (preferredCategoryId) categories = categories.filter((cat) => Number(cat.category_id) === preferredCategoryId);
  const allowed = categories.map((cat) => Number(cat.category_id));
  let combos = [];
  if (allowed.length) {
    [combos] = await pool.query(`SELECT DISTINCT c.court_id,c.court_name,cat.category_id,cat.category_name,m.bracket_id,COALESCE(b.bracket_name,'Main bracket') AS bracket_name,COALESCE(b.bracket_order,0) AS bracket_order FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id JOIN courts c ON c.court_id=ms.court_id LEFT JOIN brackets b ON b.bracket_id=m.bracket_id WHERE cat.tournament_id=? AND cat.category_id IN (${allowed.map(() => '?').join(',')}) ORDER BY c.court_name,cat.category_name,bracket_order,bracket_name`, [tournamentId, ...allowed]);
  }
  const courts = new Map();
  for (const row of combos) {
    const courtId = Number(row.court_id); if (!courts.has(courtId)) courts.set(courtId, { id: courtId, name: row.court_name, items: [] });
    const token = `${Number(row.category_id)}:${Number(row.bracket_id || 0)}`;
    if (!courts.get(courtId).items.some((item) => item.token === token)) courts.get(courtId).items.push({ token, category_id: Number(row.category_id), category_name: row.category_name, bracket_name: row.bracket_name });
  }
  return { tournament, categories, courts: [...courts.values()] };
}

function renderSequence(req, res, pool, tournamentId, preferredCategoryId, error = '') {
  return loadExportChoices(pool, tournamentId, preferredCategoryId).then(({ tournament, categories, courts }) => {
    if (!tournament) return res.status(404).send('Tournament not found.');
    res.status(error ? 422 : 200).render('schedule-export', { page: 'schedule', title: 'Export Tournament Schedule', tournamentId, preferredCategoryId, tournament, categories, courts, error, values: req.body || {} });
  });
}

function excelDate(raw) { return /^\d{4}-\d{2}-\d{2}$/.test(raw || '') && !Number.isNaN(Date.parse(`${raw}T00:00:00Z`)); }
function storedDay(row) {
  const raw = String(row.tournament_day || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (/^\d+$/.test(raw) && row.start_date) { const d = new Date(`${String(row.start_date).slice(0,10)}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + Math.max(0, Number(raw) - 1)); return d.toISOString().slice(0,10); }
  return String(row.start_date || '').slice(0, 10);
}
function dateText(value) { if (!value || !excelDate(value)) return ''; const [y,m,d]=value.split('-'); return `${d}/${m}/${y}`; }

async function buildWorkbook(rows, { eventDate, startTime, interval }) {
  const catNames = new Map(); for (const row of rows) catNames.set(Number(row.category_id), row.category_name);
  const catColor = new Map([...catNames.entries()].sort((a,b)=>String(a[1]).localeCompare(String(b[1]),undefined,{numeric:true,sensitivity:'base'})).map(([id],i)=>[id,palette[i%palette.length]]));
  const courtNames = new Map(); for (const row of rows) courtNames.set(Number(row.court_id), row.court_name);
  const orderedCourts = [...courtNames.keys()].sort((a,b)=>String(courtNames.get(a)).localeCompare(String(courtNames.get(b)),undefined,{numeric:true,sensitivity:'base'}));
  const groups = new Map();
  for (const row of rows) {
    const key = eventDate || storedDay(row) || 'Unspecified date';
    if (!groups.has(key)) groups.set(key, new Map());
    const courts = groups.get(key); const cid = Number(row.court_id);
    if (!courts.has(cid)) courts.set(cid, []);
    courts.get(cid).push(row);
  }
  const workbook = new ExcelJS.Workbook(); workbook.creator='COURTCTRL'; workbook.subject='Tournament schedule'; workbook.title='Combined Court Schedule';
  const autoTiming = Boolean(startTime && interval);
  for (const [groupDate, courtGroups] of groups) {
    const courts = [...courtGroups.keys()].sort((a,b)=>String(courtNames.get(a)).localeCompare(String(courtNames.get(b)),undefined,{numeric:true,sensitivity:'base'}));
    const baseTitle = groupDate !== 'Unspecified date' && excelDate(groupDate) ? new Date(`${groupDate}T12:00:00Z`).toLocaleDateString('en-US',{month:'short',day:'2-digit',timeZone:'UTC'}) : 'Schedule';
    let sheetTitle=baseTitle.slice(0,31),suffix=2;
    while(workbook.getWorksheet(sheetTitle)){const tail=` (${suffix++})`;sheetTitle=`${baseTitle.slice(0,31-tail.length)}${tail}`;}
    const sheet = workbook.addWorksheet(sheetTitle);
    const courtRows = new Map(courts.map((id)=>[id,courtGroups.get(id)]));
    const maxRows = Math.max(0,...[...courtRows.values()].map((list)=>list.length));
    sheet.getColumn(1).width=13; sheet.getColumn(2).width=13;
    const headers=['CATEGORY','BRACKET','MATCH #','NAME OF PLAYERS','Round']; const widths=[19,14,12,45,15];
    courts.forEach((courtId,index)=>{
      const start=3+index*5, end=start+4;
      sheet.mergeCells(1,start,1,end); const head=sheet.getCell(1,start); head.value=String(courtNames.get(courtId)).toUpperCase(); head.font={bold:true,size:11,color:{argb:'FF1F1F1F'}}; head.fill={type:'pattern',pattern:'solid',fgColor:{argb:courtColors[index%courtColors.length]}}; head.alignment={horizontal:'center',vertical:'middle'};
      for(let j=0;j<5;j++){sheet.getColumn(start+j).width=widths[j];const cell=sheet.getCell(2,start+j);cell.value=headers[j];cell.font={bold:true,size:9};cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFF2F2F2'}};cell.alignment={horizontal:'center',vertical:'middle',wrapText:true};cell.border={top:border,bottom:border,left:border,right:border};}
      for(let col=start;col<=end;col++)sheet.getCell(1,col).border={top:border,bottom:border,left:border,right:border};
    });
    for(const [col,value] of [[1,'DATE'],[2,'TIME']]){const cell=sheet.getCell(2,col);cell.value=value;cell.font={bold:true,size:9};cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFF2F2F2'}};cell.alignment={horizontal:'center',vertical:'middle'};cell.border={top:border,bottom:border,left:border,right:border};}
    sheet.getRow(1).height=22; sheet.getRow(2).height=25;
    for(let r=0;r<maxRows;r++){
      const rowNum=r+3;const dateValues=[];const timeValues=[];
      for(const courtId of courts){const item=courtRows.get(courtId)[r];if(!item)continue;const md=storedDay(item);if(md)dateValues.push(md);const tm=String(item.scheduled_start||'').trim();if(tm&&tm!=='00:00:00')timeValues.push(tm.slice(0,5));}
      let eventDay=eventDate || ([...new Set(dateValues)].length===1?dateValues[0]:'');let eventTime='';
      if(autoTiming){let minutes=Number(startTime.slice(0,2))*60+Number(startTime.slice(3,5))+r*Number(interval);const days=Math.floor(minutes/1440);minutes%=1440;eventTime=`${String(Math.floor(minutes/60)).padStart(2,'0')}:${String(minutes%60).padStart(2,'0')}`;if(days&&eventDay){const d=new Date(`${eventDay}T12:00:00Z`);d.setUTCDate(d.getUTCDate()+days);eventDay=d.toISOString().slice(0,10);}}
      else if(new Set(timeValues).size===1&&timeValues.length)eventTime=timeValues[0];
      const dateCell=sheet.getCell(rowNum,1);dateCell.value=dateText(eventDay);dateCell.alignment={horizontal:'center',vertical:'middle'};dateCell.border={top:border,bottom:border,left:border,right:border};
      const timeCell=sheet.getCell(rowNum,2);timeCell.value=eventTime?new Date(`1970-01-01T${eventTime}:00Z`).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',timeZone:'UTC'}):'';timeCell.alignment={horizontal:'center',vertical:'middle'};timeCell.border={top:border,bottom:border,left:border,right:border};
      if(!dateCell.value)dateCell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFFFE0B2'}};
      timeCell.fill={type:'pattern',pattern:'solid',fgColor:{argb:timeCell.value?'FFFFFF00':'FFFFE0B2'}};
      courts.forEach((courtId,index)=>{
        const match=courtRows.get(courtId)[r];if(!match)return;const start=3+index*5;const values=[match.category_name,match.bracket_name,`Match ${Number(match.match_number)}`,`${match.entry1_name||'TBD / BYE'}\nvs\n${match.entry2_name||'TBD / BYE'}`,match.round_name];
        values.forEach((value,j)=>{const cell=sheet.getCell(rowNum,start+j);cell.value=value;cell.font={size:9,bold:j===0||j===3};cell.alignment={vertical:'middle',wrapText:true};cell.border={top:border,bottom:border,left:border,right:border};if(j===0)cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:catColor.get(Number(match.category_id))}};});
      });
      sheet.getRow(rowNum).height=42;
    }
    sheet.views=[{state:'frozen',xSplit:2,ySplit:2}]; sheet.pageSetup={orientation:'landscape',paperSize:8,fitToPage:true,fitToWidth:1,fitToHeight:0}; sheet.pageMargins={left:0.15,right:0.15,top:0.25,bottom:0.25,header:0.1,footer:0.1};
  }
  if(!workbook.worksheets.length)throw new Error('No scheduled matches found for the selected categories.');
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

module.exports = function registerScheduleExportRoutes(app,{pool}) {
  app.get('/schedule_export.php',async(req,res,next)=>{
    try{const tournamentId=positiveInt(req.query.tournament_id);if(!tournamentId)return res.status(400).send('A valid tournament is required.');const preferred=positiveInt(req.query.all_categories)?0:positiveInt(req.query.category_id);return await renderSequence(req,res,pool,tournamentId,preferred);}
    catch(error){next(error);}
  });
  app.post('/schedule_export.php',async(req,res,next)=>{
    try{
      const tournamentId=positiveInt(req.body.tournament_id);const preferred=positiveInt(req.body.category_id);const choices=await loadExportChoices(pool,tournamentId,preferred);
      if(!choices.tournament)return res.status(404).send('Tournament not found.');
      const validIds=choices.categories.map((row)=>Number(row.category_id));const rawSequence=Array.isArray(req.body.category_sequence)?req.body.category_sequence:req.body.category_sequence==null?[]:[req.body.category_sequence];
      const categorySequence=[...new Set(rawSequence.map(Number).filter((id)=>validIds.includes(id)))];
      if(!categorySequence.length)return renderSequence(req,res,pool,tournamentId,preferred,'No valid category sequence was submitted.');
      const eventDate=String(req.body.event_date||'').trim();const startTime=String(req.body.event_start_time||'').trim();const interval=String(req.body.game_interval||'').trim();
      if(eventDate&&!excelDate(eventDate))return renderSequence(req,res,pool,tournamentId,preferred,'Invalid event date.');
      if(startTime&&!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startTime))return renderSequence(req,res,pool,tournamentId,preferred,'Invalid start time.');
      if(interval&&(!/^\d+$/.test(interval)||Number(interval)<1||Number(interval)>240))return renderSequence(req,res,pool,tournamentId,preferred,'Game interval must be between 1 and 240 minutes.');
      const catPriority=new Map(categorySequence.map((id,index)=>[id,index]));
      const postedCourt=req.body.court_bracket_sequence||{};const courtPriority=new Map();for(const [id,value] of Object.entries(postedCourt)){const list=Array.isArray(value)?value:[value];courtPriority.set(Number(id),new Map([...new Set(list.map(String))].map((token,index)=>[token,index])));}
      const [rows]=await pool.query(`SELECT cat.category_id,cat.category_name,ms.tournament_day,t.start_date,ms.scheduled_start,ms.schedule_order,c.court_id,c.court_name,m.bracket_id,COALESCE(b.bracket_name,'Main bracket') AS bracket_name,COALESCE(b.bracket_order,0) AS bracket_order,m.match_number,m.round_name,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id JOIN tournaments t ON t.tournament_id=cat.tournament_id JOIN courts c ON c.court_id=ms.court_id LEFT JOIN brackets b ON b.bracket_id=m.bracket_id LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id WHERE cat.tournament_id=? AND cat.category_id IN (${categorySequence.map(()=>'?').join(',')})`,[tournamentId,...categorySequence]);
      if(!rows.length)return renderSequence(req,res,pool,tournamentId,preferred,'No scheduled matches found.');
      const priority=(row)=>courtPriority.get(Number(row.court_id))?.get(`${Number(row.category_id)}:${Number(row.bracket_id||0)}`)??Number.MAX_SAFE_INTEGER;
      rows.sort((a,b)=>storedDay(a).localeCompare(storedDay(b))||String(a.court_name).localeCompare(String(b.court_name),undefined,{numeric:true,sensitivity:'base'})||priority(a)-priority(b)||(catPriority.get(Number(a.category_id))??999999)-(catPriority.get(Number(b.category_id))??999999)||Number(a.schedule_order||0)-Number(b.schedule_order||0)||Number(a.match_number||0)-Number(b.match_number||0));
      const buffer=await buildWorkbook(rows,{eventDate,startTime,interval});const file=`courtctrl_match_schedule_${new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14)}.xlsx`;
      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.set('Content-Disposition',`attachment; filename="${file}"`);res.set('Cache-Control','no-store');res.send(buffer);
    }catch(error){next(error);}
  });
};
