const { rankRoundRobinRows } = require('./standings');
const { positiveInt } = require('./helpers');

const defaultFormat = { games_per_match: 1, points_to_win: 11, win_by_two: 1 };
const toList = (value) => Array.isArray(value) ? value : value == null ? [] : [value];

function advance(connection, matchId, entrantId, loser = false) {
  return connection.execute(`SELECT ${loser?'loser_next_match_id AS next_match_id,loser_slot AS winner_slot':'next_match_id,winner_slot'} FROM matches WHERE match_id=?`,[matchId]).then(async([[source]])=>{
    if(!source?.next_match_id||!source?.winner_slot)return;
    const column=source.winner_slot==='Entry1'?'entry1_id':'entry2_id';
    await connection.execute(`UPDATE matches SET ${column}=?,match_status=IF(match_status='Pending','Ready',match_status) WHERE match_id=?`,[entrantId,source.next_match_id]);
  });
}

async function loadScoringPage(req, pool) {
  const [tournaments]=await pool.execute('SELECT tournament_id,tournament_name FROM tournaments ORDER BY tournament_id DESC');
  let tournamentId=positiveInt(req.query.tournament_id,positiveInt(req.body.tournament_id,positiveInt(req.session.active_tournament_id)));
  if(!tournaments.some(item=>Number(item.tournament_id)===tournamentId))tournamentId=Number(tournaments[0]?.tournament_id||0);
  if(tournamentId)req.session.active_tournament_id=tournamentId;
  const tournament=tournaments.find(item=>Number(item.tournament_id)===tournamentId)||null;
  const [categories]=tournament?await pool.execute('SELECT category_id,category_name FROM categories WHERE tournament_id=? ORDER BY category_name',[tournamentId]):[[]];
  const categoryId=positiveInt(req.query.category_id,positiveInt(req.body.category_id));const category=categories.find(item=>Number(item.category_id)===categoryId)||null;
  const [courts]=tournament?await pool.execute('SELECT court_id,court_name FROM courts WHERE tournament_id=? AND is_active=1 ORDER BY court_name',[tournamentId]):[[]];
  let format={...defaultFormat};let roundFormats={};let matches=[];let standings=[];let choices=[];
  if(category){
    const [[saved]]=await pool.execute('SELECT games_per_match,points_to_win,win_by_two FROM category_scoring_settings WHERE category_id=?',[categoryId]);if(saved)format={...format,...saved};
    const [roundRows]=await pool.execute('SELECT round_name,games_per_match,points_to_win,win_by_two FROM category_round_scoring_settings WHERE category_id=?',[categoryId]);for(const row of roundRows)roundFormats[row.round_name]=row;
    [matches]=await pool.execute(`SELECT m.*,b.bracket_name,b.bracket_order,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,c.court_name,ms.court_id,ms.schedule_order,ms.tournament_day,ms.scheduled_start
      FROM matches m LEFT JOIN brackets b ON b.bracket_id=m.bracket_id LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id LEFT JOIN match_schedules ms ON ms.match_id=m.match_id LEFT JOIN courts c ON c.court_id=ms.court_id
      WHERE m.category_id=? ORDER BY COALESCE(ms.schedule_order,999999),b.bracket_order,m.match_number`,[categoryId]);
    const ids=matches.map(m=>Number(m.match_id));const scores={};if(ids.length){const [rows]=await pool.query(`SELECT match_id,game_number,entry1_score,entry2_score FROM match_scores WHERE match_id IN (${ids.map(()=>'?').join(',')}) ORDER BY game_number`,ids);for(const row of rows)(scores[Number(row.match_id)] ||= []).push(row);}
    matches=matches.map(match=>({...match,scores:scores[Number(match.match_id)]||[]}));
    const rr=matches.filter(match=>String(match.round_name).toLowerCase()==='round robin');const tables=new Map();const headToHead={};
    for(const match of rr){const first=Number(match.entry1_id||0);const second=Number(match.entry2_id||0);if(!first||!second)continue;const bracketId=Number(match.bracket_id||0);if(!tables.has(bracketId))tables.set(bracketId,{});const group=tables.get(bracketId);for(const [id,name] of [[first,match.entry1_name],[second,match.entry2_name]])if(!group[id])group[id]={name,played:0,wins:0,losses:0,scored:0,conceded:0};const a=match.scores.reduce((n,row)=>n+Number(row.entry1_score),0);const b=match.scores.reduce((n,row)=>n+Number(row.entry2_score),0);let winner=Number(match.winner_entry_id||0);if(!winner&&String(match.match_status).toLowerCase()==='completed'&&a!==b)winner=a>b?first:second;if(!winner)continue;headToHead[bracketId] ||= {};headToHead[bracketId][winner] ||= {};headToHead[bracketId][winner][winner===first?second:first]=(headToHead[bracketId][winner][winner===first?second:first]||0)+1;for(const [id,scored,conceded] of [[first,a,b],[second,b,a]]){const row=group[id];row.played++;row.scored+=scored;row.conceded+=conceded;if(id===winner)row.wins++;else row.losses++;}}
    const [bracketRows]=await pool.execute('SELECT bracket_id,bracket_name,bracket_order FROM brackets WHERE category_id=? ORDER BY bracket_order',[categoryId]);
    standings=bracketRows.filter(bracket=>rr.some(match=>Number(match.bracket_id)===Number(bracket.bracket_id))).map(bracket=>({name:bracket.bracket_name,order:Number(bracket.bracket_order),rows:rankRoundRobinRows(tables.get(Number(bracket.bracket_id))||{},headToHead[Number(bracket.bracket_id)]||{})}));
  }
  const [choiceRows]=tournament?await pool.execute(`SELECT m.match_id,m.round_name,m.match_number,cat.category_name,b.bracket_order,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,c.court_name,ms.court_id,ms.is_manual_override
    FROM matches m JOIN match_schedules ms ON ms.match_id=m.match_id JOIN categories cat ON cat.category_id=m.category_id LEFT JOIN brackets b ON b.bracket_id=m.bracket_id LEFT JOIN courts c ON c.court_id=ms.court_id LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id
    WHERE cat.tournament_id=? AND m.match_status IN ('Pending','Ready','Scheduled') ORDER BY ms.is_manual_override DESC,ms.schedule_order,m.match_id`,[tournamentId]):[[]];
  choices=choiceRows;
  return {page:'scoring',title:'Scoring & Standings',tournamentId,tournament,tournaments,categories,categoryId,category,courts,format,roundFormats,matches,standings,choices,error:'',stage:req.query.active_stage==='elim'?'elim':'rr'};
}

module.exports = function registerScoringRoutes(app,{pool,transaction}){
  app.get('/scoring.php',async(req,res,next)=>{try{res.render('scoring',await loadScoringPage(req,pool));}catch(error){next(error);}});
  app.post('/scoring.php',async(req,res,next)=>{
    const tournamentId=positiveInt(req.body.tournament_id);const categoryId=positiveInt(req.body.category_id);const matchId=positiveInt(req.body.match_id);const action=String(req.body.action||'');const stage=req.body.active_stage==='elim'?'elim':'rr';
    try{
      if(action==='save_scoring_settings'||action==='save_round_scoring_settings'){
        const games=Math.max(1,Math.min(3,Number.parseInt(req.body.games_per_match,10)||1));const points=Math.max(1,Math.min(99,Number.parseInt(req.body.points_to_win,10)||11));const win=String(req.body.win_by_two||'')==='1'?1:0;
        if(action==='save_scoring_settings')await pool.execute('INSERT INTO category_scoring_settings(category_id,games_per_match,points_to_win,win_by_two) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE games_per_match=VALUES(games_per_match),points_to_win=VALUES(points_to_win),win_by_two=VALUES(win_by_two)',[categoryId,games,points,win]);
        else{const round=String(req.body.round_name||'').trim();if(!round)throw new Error('Choose a round.');await pool.execute('INSERT INTO category_round_scoring_settings(category_id,round_name,games_per_match,points_to_win,win_by_two) VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE games_per_match=VALUES(games_per_match),points_to_win=VALUES(points_to_win),win_by_two=VALUES(win_by_two)',[categoryId,round,games,points,win]);}
      }else if(action==='assign_next_match'){
        const courtId=positiveInt(req.body.court_id);const assigned=positiveInt(req.body.assignment_match_id);
        const [[valid]]=await pool.execute("SELECT ms.schedule_id FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id JOIN courts c ON c.court_id=? AND c.tournament_id=cat.tournament_id AND c.is_active=1 WHERE ms.match_id=? AND cat.tournament_id=? AND m.match_status IN ('Pending','Ready','Scheduled')",[courtId,assigned,tournamentId]);if(!valid)throw new Error('Choose a scheduled match and active court from this tournament.');
        await pool.execute("UPDATE match_schedules ms JOIN matches m ON m.match_id=ms.match_id SET ms.is_manual_override=0 WHERE ms.court_id=? AND m.match_status IN ('Pending','Ready','Scheduled')",[courtId]);await pool.execute('UPDATE match_schedules SET court_id=?,is_manual_override=1 WHERE match_id=?',[courtId,assigned]);
      }else if(action==='start_match'){
        await pool.execute("UPDATE matches SET match_status='Ongoing' WHERE match_id=? AND category_id=? AND match_status IN ('Scheduled','Ready','Pending')",[matchId,categoryId]);
      }else if(action==='auto_complete_round_robin'||action==='auto_complete_elimination'){
        const elimination=action==='auto_complete_elimination';
        await transaction(async db=>{
          const [todo]=await db.execute(`SELECT match_id,round_name,entry1_id,entry2_id,winner_entry_id,match_status FROM matches WHERE category_id=? AND ${elimination?"LOWER(round_name)<>'round robin'":"LOWER(round_name)='round robin'"} ORDER BY match_number`,[categoryId]);
          for(const match of todo){
            if(['Cancelled','Skipped'].includes(match.match_status)||match.match_status==='Completed'&&match.winner_entry_id||!match.entry1_id||!match.entry2_id)continue;
            const [[{total}]]=await db.execute('SELECT COUNT(*) AS total FROM match_scores WHERE match_id=?',[match.match_id]);if(Number(total))continue;
            const [[categoryFmt]]=await db.execute('SELECT games_per_match,points_to_win,win_by_two FROM category_scoring_settings WHERE category_id=?',[categoryId]);
            const [[roundFmt]]=await db.execute('SELECT games_per_match,points_to_win,win_by_two FROM category_round_scoring_settings WHERE category_id=? AND round_name=?',[categoryId,match.round_name]);
            const fmt={...defaultFormat,...categoryFmt,...roundFmt};const target=Number(fmt.points_to_win);const games=Math.max(1,Math.min(3,Number(fmt.games_per_match)));const needed=Math.ceil(games/2);const winner=Number(match.entry1_id)+(Math.random()<.5?0:Number(match.entry2_id)-Number(match.entry1_id));let wins=0;
            for(let game=1;game<=needed;game++){const margin=Number(fmt.win_by_two)?2+Math.floor(Math.random()*4):1+Math.floor(Math.random()*3);const high=Number(fmt.win_by_two)?target+Math.floor(Math.random()*4):target;const low=Math.max(0,high-margin);const a=winner===Number(match.entry1_id)?high:low;const b=winner===Number(match.entry1_id)?low:high;await db.execute('INSERT INTO match_scores(match_id,game_number,entry1_score,entry2_score) VALUES(?,?,?,?)',[match.match_id,game,a,b]);wins++;}
            const gameWinner=wins>=needed?winner:Number(match.entry2_id);
            await db.execute("UPDATE matches SET winner_entry_id=?,match_status='Completed' WHERE match_id=?",[gameWinner,match.match_id]);
            await advance(db,Number(match.match_id),gameWinner);await advance(db,Number(match.match_id),gameWinner===Number(match.entry1_id)?Number(match.entry2_id):Number(match.entry1_id),true);
          }
        });
      }else if(action==='change_match_court'||action==='assign_bracket_court'){
        const courtId=positiveInt(req.body.court_id);const [[court]]=await pool.execute('SELECT court_id FROM courts WHERE court_id=? AND tournament_id=? AND is_active=1',[courtId,tournamentId]);if(!court)throw new Error('Choose an active court for this tournament.');
        const matchIds=action==='assign_bracket_court'?(await pool.execute('SELECT m.match_id FROM matches m JOIN brackets b ON b.bracket_id=m.bracket_id WHERE m.category_id=? AND b.bracket_id=?',[categoryId,positiveInt(req.body.bracket_id)]))[0].map(row=>Number(row.match_id)):[matchId];
        for(const id of matchIds){const [[sched]]=await pool.execute('SELECT schedule_id FROM match_schedules WHERE match_id=?',[id]);if(sched)await pool.execute('UPDATE match_schedules SET court_id=?,is_manual_override=1 WHERE match_id=?',[courtId,id]);else await pool.execute('INSERT INTO match_schedules(match_id,tournament_day,scheduled_start,scheduled_end,court_id,schedule_order,is_manual_override) VALUES(?,1,NULL,NULL,?,?,1)',[id,courtId,id]);}
      }else if(action==='save_scores'||action==='save_bronze_scores'){
        const [[match]]=await pool.execute('SELECT entry1_id,entry2_id,round_name FROM matches WHERE match_id=? AND category_id=?',[matchId,categoryId]);if(!match)throw new Error('Match not found.');if(!match.entry1_id||!match.entry2_id)throw new Error('Both players must be assigned before scoring this match.');if(action==='save_bronze_scores'&&String(match.round_name).toLowerCase()!=='bronze match')throw new Error('This scoring form is not a Bronze Match.');
        const [[categoryFormat]]=await pool.execute('SELECT games_per_match,points_to_win,win_by_two FROM category_scoring_settings WHERE category_id=?',[categoryId]);const fmt={...defaultFormat,...categoryFormat};const [[roundFormat]]=await pool.execute('SELECT games_per_match,points_to_win,win_by_two FROM category_round_scoring_settings WHERE category_id=? AND round_name=?',[categoryId,match.round_name]);const use={...fmt,...roundFormat};
        const aScores=toList(req.body.score1);const bScores=toList(req.body.score2);let winsA=0,winsB=0,gameNo=0;const needed=Math.ceil(Number(use.games_per_match)/2);const inserted=[];
        for(let i=0;i<Number(use.games_per_match);i++){const av=String(aScores[i]??'').trim();const bv=String(bScores[i]??'').trim();if(!av&&!bv)continue;if(!av||!bv)throw new Error('Enter both team scores for a game, or leave both blank.');if(!/^\d+$/.test(av)||!/^\d+$/.test(bv)||av===bv)throw new Error('Scores must be whole non-negative numbers and cannot be tied.');const a=Number(av),b=Number(bv),high=Math.max(a,b),low=Math.min(a,b),target=Number(use.points_to_win);if(high<target||(Number(use.win_by_two)&&high-low<2))throw new Error(`Game ${gameNo+1}: winner must reach ${target} points${Number(use.win_by_two)?' and win by 2':''}.`);if(high>target&&!Number(use.win_by_two))throw new Error(`Game ${gameNo+1}: score cannot exceed ${target} when win-by-two is disabled.`);if(winsA>=needed||winsB>=needed)throw new Error('Scores include games after the match was already decided.');gameNo++;if(a>b)winsA++;else winsB++;inserted.push([gameNo,a,b]);}
        if(!gameNo)throw new Error('Enter scores before saving or finishing the match.');const winner=winsA>=needed?Number(match.entry1_id):winsB>=needed?Number(match.entry2_id):null;
        await transaction(async db=>{await db.execute('DELETE FROM match_scores WHERE match_id=?',[matchId]);for(const row of inserted)await db.execute('INSERT INTO match_scores(match_id,game_number,entry1_score,entry2_score) VALUES(?,?,?,?)',[matchId,...row]);await db.execute('UPDATE matches SET winner_entry_id=?,match_status=? WHERE match_id=? AND category_id=?',[winner,winner?'Completed':'Ongoing',matchId,categoryId]);if(winner){await advance(db,matchId,winner);const loser=winner===Number(match.entry1_id)?Number(match.entry2_id):Number(match.entry1_id);await advance(db,matchId,loser,true);}});
      }else if(action==='finish_match'){
        const winner=positiveInt(req.body.winner_entry_id);const [[match]]=await pool.execute('SELECT entry1_id,entry2_id FROM matches WHERE match_id=? AND category_id=?',[matchId,categoryId]);if(!match||![Number(match.entry1_id),Number(match.entry2_id)].includes(winner))throw new Error('Select a valid winner.');await transaction(async db=>{await db.execute("UPDATE matches SET winner_entry_id=?,match_status='Completed' WHERE match_id=?",[winner,matchId]);await advance(db,matchId,winner);await advance(db,matchId,winner===Number(match.entry1_id)?Number(match.entry2_id):Number(match.entry1_id),true);});
      }else if(action==='generate_elimination'){
        const qualify=Math.max(1,Math.min(4,Number.parseInt(req.body.qualify_per_bracket,10)||2));
        await transaction(async db=>{
          const [[{unfinished}]]=await db.execute("SELECT COUNT(*) AS unfinished FROM matches WHERE category_id=? AND LOWER(round_name)='round robin' AND winner_entry_id IS NULL",[categoryId]);if(Number(unfinished))throw new Error(`There are ${unfinished} unfinished Round Robin matches. Complete them first.`);
          const [[{existing}]]=await db.execute("SELECT COUNT(*) AS existing FROM matches WHERE category_id=? AND LOWER(round_name)<>'round robin'",[categoryId]);if(Number(existing))throw new Error(`This category already has ${existing} elimination matches.`);
          const [rows]=await db.execute(`SELECT m.bracket_id,m.entry1_id,m.entry2_id,m.winner_entry_id,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,COALESCE(SUM(ms.entry1_score),0) AS score1,COALESCE(SUM(ms.entry2_score),0) AS score2,b.bracket_name,b.bracket_order
            FROM matches m JOIN brackets b ON b.bracket_id=m.bracket_id LEFT JOIN match_scores ms ON ms.match_id=m.match_id LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id WHERE m.category_id=? AND LOWER(m.round_name)='round robin' AND m.winner_entry_id IS NOT NULL GROUP BY m.match_id,b.bracket_name,b.bracket_order,m.entry1_id,m.entry2_id,m.winner_entry_id,e1.entry_name,e2.entry_name ORDER BY b.bracket_order,m.match_number`,[categoryId]);
          if(!rows.length)throw new Error('No completed Round Robin scores were found.');
          const tables=new Map(),h2h=new Map();for(const row of rows){const bid=Number(row.bracket_id);if(!tables.has(bid))tables.set(bid,{});const entries=tables.get(bid);for(const [id,name] of [[Number(row.entry1_id),row.entry1_name],[Number(row.entry2_id),row.entry2_name]])if(id&&!entries[id])entries[id]={name,wins:0,scored:0,conceded:0};const first=Number(row.entry1_id),second=Number(row.entry2_id);if(!first||!second)continue;const a=Number(row.score1),b=Number(row.score2);entries[first].scored+=a;entries[first].conceded+=b;entries[second].scored+=b;entries[second].conceded+=a;let winner=Number(row.winner_entry_id||0);if(!winner&&a!==b)winner=a>b?first:second;if(winner){entries[winner].wins++;const loser=winner===first?second:first;const group=h2h.get(bid)||{};h2h.set(bid,group);group[winner] ||= {};group[winner][loser]=(group[winner][loser]||0)+1;}}
          const groupBracketIds=[...tables.keys()].sort((a,b)=>a-b);const groups=groupBracketIds.map(id=>Object.entries(tables.get(id)).reduce((obj,[entryId,row])=>(obj[entryId]={...row,played:0},obj),{}));
          const ordered=groups.map((group,index)=>({group,index,rows:rankRoundRobinRows(group,h2h.get(groupBracketIds[index])||{})}));
          const qualified=[];for(let rank=0;rank<qualify;rank++)for(const group of ordered){if(group.rows[rank])qualified.push({id:group.rows[rank].entry_id,name:group.rows[rank].name});}
          if(qualified.length<2)throw new Error(`Only ${qualified.length} entries qualified.`);let size=1;while(size<qualified.length)size*=2;if(size!==qualified.length)throw new Error('Qualified entries must total a power of 2. Adjust qualifiers per bracket.');
          const rounds=[];for(let remaining=size;remaining>1;remaining/=2)rounds.push(remaining===2?'Final':remaining===4?'Semifinals':remaining===8?'Quarterfinals':remaining===16?'Round of 16':`Round of ${remaining}`);
          const [[{maxOrder}]]=await db.execute('SELECT COALESCE(MAX(bracket_order),0) AS maxOrder FROM brackets WHERE category_id=?',[categoryId]);const bracketIds=[];for(let i=0;i<rounds.length;i++){const [insert]=await db.execute('INSERT INTO brackets(category_id,bracket_name,bracket_order) VALUES(?,?,?)',[categoryId,rounds[i],Number(maxOrder)+i+1]);bracketIds.push(Number(insert.insertId));}
          let nextNo=1;const matchRounds=[];for(let round=0;round<rounds.length;round++){const count=size/(2**(round+1));const ids=[];for(let i=0;i<count;i++){const first=round===0?qualified[i*2].id:null;const second=round===0?qualified[i*2+1].id:null;const [insert]=await db.execute("INSERT INTO matches(category_id,bracket_id,round_name,match_number,entry1_id,entry2_id,match_status) VALUES(?,?,?,?,?,?, 'Pending')",[categoryId,bracketIds[round],rounds[round],nextNo++,first,second]);ids.push(Number(insert.insertId));}matchRounds.push(ids);}
          for(let round=0;round<matchRounds.length-1;round++)for(let i=0;i<matchRounds[round].length;i++)await db.execute('UPDATE matches SET next_match_id=?,winner_slot=? WHERE match_id=?',[matchRounds[round+1][Math.floor(i/2)],i%2===0?'Entry1':'Entry2',matchRounds[round][i]]);
          const semiIndex=rounds.indexOf('Semifinals');if(semiIndex>=0&&matchRounds[semiIndex].length===2){const [bronzeBracket]=await db.execute('INSERT INTO brackets(category_id,bracket_name,bracket_order) VALUES(?,?,?)',[categoryId,'Bronze Match',Number(maxOrder)+rounds.length+1]);const [bronzeMatch]=await db.execute("INSERT INTO matches(category_id,bracket_id,round_name,match_number,entry1_id,entry2_id,match_status) VALUES(?,?,'Bronze Match',?,NULL,NULL,'Pending')",[categoryId,bronzeBracket.insertId,nextNo]);for(let i=0;i<2;i++)await db.execute('UPDATE matches SET loser_next_match_id=?,loser_slot=? WHERE match_id=?',[bronzeMatch.insertId,i===0?'Entry1':'Entry2',matchRounds[semiIndex][i]]);}
        });
      }else throw new Error('Unknown scoring action.');
      return res.redirect(`/scoring.php?tournament_id=${tournamentId}&category_id=${categoryId}&active_stage=${stage}`);
    }catch(error){
      try{const data=await loadScoringPage(req,pool);data.error=error.message;res.status(422).render('scoring',data);}catch(renderError){next(renderError);}
    }
  });
};
