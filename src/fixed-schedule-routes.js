const path = require('node:path');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { positiveInt } = require('./helpers');

const uploadSchedule = multer({storage:multer.memoryStorage(),limits:{fileSize:15*1024*1024},fileFilter:(_req,file,done)=>path.extname(file.originalname).toLowerCase()==='.xlsx'?done(null,true):done(new Error('Upload an .xlsx workbook. Convert legacy .xls files to .xlsx before importing.'))});
const normalize = (value) => String(value||'').toLowerCase().replace(/[^a-z0-9]+/g,'');

function parseTime(value) {
  if (value instanceof Date) return `${String(value.getUTCHours()).padStart(2,'0')}:${String(value.getUTCMinutes()).padStart(2,'0')}:00`;
  if (typeof value === 'number' && Number.isFinite(value)) { const seconds=Math.round((value%1)*86400)%86400;return `${String(Math.floor(seconds/3600)).padStart(2,'0')}:${String(Math.floor(seconds%3600/60)).padStart(2,'0')}:00`; }
  const text=String(value??'').trim(); if(!text)return null;
  let match=text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]m)?$/i);if(!match)return null;
  let h=Number(match[1]);const m=Number(match[2]);const meridiem=(match[3]||'').toLowerCase();if(h>23||m>59)return null;if(meridiem){if(h<1||h>12)return null;h=h%12+(meridiem==='pm'?12:0);}
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:00`;
}
function plusMinutes(time,minutes){const [h,m,s]=time.split(':').map(Number);const d=new Date(Date.UTC(2000,0,1,h,m,s));d.setUTCMinutes(d.getUTCMinutes()+minutes);return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}:${String(d.getUTCSeconds()).padStart(2,'0')}`;}

module.exports = function registerFixedScheduleRoutes(app,{pool,transaction}){
  async function render(req,res,errors=[],success=''){
    const [tournaments]=await pool.execute('SELECT tournament_id,tournament_name,start_date FROM tournaments ORDER BY start_date DESC,tournament_id DESC');
    let tournamentId=positiveInt(req.query.tournament_id,positiveInt(req.body?.tournament_id,positiveInt(req.session.active_tournament_id)));
    if(!tournaments.some(t=>Number(t.tournament_id)===tournamentId))tournamentId=Number(tournaments[0]?.tournament_id||0);
    if(tournamentId)req.session.active_tournament_id=tournamentId;
    res.status(errors.length?422:200).render('fixed-schedule',{page:'schedule',title:'Fixed Schedule Import',tournamentId,tournaments,errors,success,date:req.body?.schedule_date||tournaments.find(t=>Number(t.tournament_id)===tournamentId)?.start_date||new Date().toISOString().slice(0,10)});
  }
  app.get('/fixed_schedule.php',(req,res,next)=>render(req,res).catch(next));
  app.post('/fixed_schedule.php',uploadSchedule.single('schedule_file'),async(req,res,next)=>{
    const tournamentId=positiveInt(req.body.tournament_id);const date=String(req.body.schedule_date||'');
    try{
      if(!req.file)throw new Error('Choose an Excel schedule file.');
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(Date.parse(`${date}T00:00:00Z`))||new Date(`${date}T00:00:00Z`).toISOString().slice(0,10)!==date)throw new Error('Choose a valid schedule date.');
      const [courts]=await pool.execute('SELECT court_id,court_name FROM courts WHERE tournament_id=? AND is_active=1 ORDER BY court_name',[tournamentId]);
      if(courts.length<8)throw new Error('This workbook has 8 court columns. Add or activate at least 8 courts before importing.');
      const workbook=new ExcelJS.Workbook();await workbook.xlsx.load(req.file.buffer);const sheet=workbook.worksheets[0];if(!sheet)throw new Error('The workbook does not contain a worksheet.');
      const [categories]=await pool.execute('SELECT category_id,category_name FROM categories WHERE tournament_id=?',[tournamentId]);
      const categoryByAlias=new Map();const canonical=new Map(categories.map((cat)=>[normalize(cat.category_name),cat]));
      const aliases={lonmd:"Low Novice Men's Doubles",'low novicedoublesmen':"Low Novice Men's Doubles",hncoed:'High Novice Coed Doubles',lownwd:"Low Novice Women's Doubles",bmd:"Beginners Men's Doubles",bwd:"Beginners Women's Doubles",bmxd:'Beginners Mixed Doubles',lownmxd:'Low Novice Mixed Doubles','40up':'40 UP'};
      for(const cat of categories)categoryByAlias.set(normalize(cat.category_name),cat);
      for(const [alias,name] of Object.entries(aliases)){const cat=canonical.get(normalize(name));if(cat)categoryByAlias.set(normalize(alias),cat);}
      const [brackets]=await pool.execute('SELECT bracket_id,category_id,bracket_name,bracket_order FROM brackets WHERE category_id IN (SELECT category_id FROM categories WHERE tournament_id=?) ORDER BY bracket_order,bracket_id',[tournamentId]);
      const bracketMap=new Map();for(const row of brackets){if(!bracketMap.has(Number(row.category_id)))bracketMap.set(Number(row.category_id),[]);bracketMap.get(Number(row.category_id)).push(row);}
      const categoryIds=categories.map(c=>Number(c.category_id));const matchesByCategory=new Map();
      if(categoryIds.length){const [matches]=await pool.query(`SELECT match_id,category_id,bracket_id,round_name,match_number FROM matches WHERE category_id IN (${categoryIds.map(()=>'?').join(',')}) ORDER BY match_number,match_id`,categoryIds);for(const match of matches){const id=Number(match.category_id);if(!matchesByCategory.has(id))matchesByCategory.set(id,[]);matchesByCategory.get(id).push(match);}}
      const scheduleRows=[];const unmatched=[];
      for(let rowNo=4;rowNo<=sheet.rowCount;rowNo++){
        const row=sheet.getRow(rowNo);const start=parseTime(row.getCell(1).value);if(!start)continue;
        for(let courtIndex=0;courtIndex<8;courtIndex++){
          const label=String(row.getCell(2+courtIndex*2).text||'').trim();const game=String(row.getCell(3+courtIndex*2).text||'').trim();
          if(!label||/OFFICIALS\s+LUNCH/i.test(label))continue;
          const matchLabel=label.match(/-\s*([A-D])\s*$/i);const letter=matchLabel?.[1]?.toUpperCase()||null;const base=label.replace(/\s*-\s*[A-D]\s*$/i,'');const cat=categoryByAlias.get(normalize(base))||categoryByAlias.get(normalize(label));
          if(!cat){unmatched.push(`Row ${rowNo}: category “${label}”`);continue;}
          const catId=Number(cat.category_id);const catBrackets=bracketMap.get(catId)||[];const matches=matchesByCategory.get(catId)||[];let bracket=null;
          if(letter){bracket=catBrackets.find(b=>String(b.bracket_name).toLowerCase()===`bracket ${letter}`.toLowerCase()||bracketLetter(Number(b.bracket_order))===letter)||null;}
          const compact=game.toUpperCase().replace(/\s+/g,'');let round='Round Robin',ordinal=0;
          let m=compact.match(/^GAME(\d+)$/);if(m){ordinal=Number(m[1]);if(!bracket&&catBrackets.length===1)bracket=catBrackets[0];}
          else if((m=compact.match(/^(QF|SF)(\d+)$/))){round=m[1]==='QF'?'Quarterfinals':'Semifinals';ordinal=Number(m[2]);}
          else if(['GOLD','BRONZE'].includes(compact)){round=compact==='GOLD'?'Final':'Bronze';ordinal=1;}
          else{unmatched.push(`Row ${rowNo}: unsupported match label “${game}”`);continue;}
          let target;
          if(round==='Round Robin'&&bracket){target=matches.filter(m=>Number(m.bracket_id)===Number(bracket.bracket_id)&&String(m.round_name).trim().toLowerCase()==='round robin')[ordinal-1];}
          else if(round==='Round Robin'&&!bracket&&catBrackets.length===1){bracket=catBrackets[0];target=matches.filter(m=>Number(m.bracket_id)===Number(bracket.bracket_id)&&String(m.round_name).trim().toLowerCase()==='round robin')[ordinal-1];}
          else{
            const aliases=round==='Quarterfinals'?['quarterfinal','quarterfinals']:round==='Semifinals'?['semifinal','semifinals']:round==='Bronze'?['bronze','bronzematch','thirdplace']:['final','finals'];
            const candidates=matches.filter(m=>aliases.includes(normalize(m.round_name)));target=candidates[ordinal-1];
          }
          if(!target){unmatched.push(`Row ${rowNo}: no database match for ${cat.category_name} / ${letter?`Bracket ${letter}`:'Elimination'} / ${game}`);continue;}
          scheduleRows.push({matchId:Number(target.match_id),courtId:Number(courts[courtIndex].court_id),start,order:rowNo*8+courtIndex+1});
        }
      }
      if(!scheduleRows.length)throw new Error('No matches could be mapped from this workbook. Check category names and game labels.');
      if(unmatched.length)throw new Error(`Import stopped because some workbook rows could not be matched: ${[...new Set(unmatched)].slice(0,8).join(' | ')}`);
      if(new Set(scheduleRows.map(row=>row.matchId)).size!==scheduleRows.length)throw new Error('The workbook assigns at least one match more than once. Each match can only have one schedule assignment.');
      await transaction(async db=>{
        const [[{total}]]=await db.execute('SELECT COUNT(*) AS total FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=?',[tournamentId]);
        if(!req.body.replace_existing&&Number(total)>0)throw new Error('This tournament already has scheduled matches. Select “Replace existing schedules” to overwrite them.');
        if(req.body.replace_existing)await db.execute('DELETE ms FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=?',[tournamentId]);
        for(const item of scheduleRows){await db.execute('INSERT INTO match_schedules(match_id,tournament_day,scheduled_start,scheduled_end,court_id,schedule_order,is_manual_override) VALUES(?,?,?,?,?,?,1)',[item.matchId,date,item.start,plusMinutes(item.start,15),item.courtId,item.order]);await db.execute("UPDATE matches SET match_status='Scheduled' WHERE match_id=?",[item.matchId]);}
      });
      return render(req,res,[],`${scheduleRows.length} match schedule assignment(s) imported successfully. Multiple courts per bracket are supported.`);
    }catch(error){try{return await render(req,res,[error.message]);}catch(renderError){next(renderError);}}
  });
};

function bracketLetter(order){let n=Math.max(1,Number(order)||1);let result='';while(n>0){n--;result=String.fromCharCode(65+n%26)+result;n=Math.floor(n/26);}return result;}
