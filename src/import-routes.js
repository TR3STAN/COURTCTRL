const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { positiveInt } = require('./helpers');

const rosterData = require('./import-rosters.json');
const depedData = JSON.parse(fs.readFileSync(path.resolve(__dirname,'..','deped_tournament_entries.json'),'utf8'));
const depedTeamChanges = [
  {category:'High Novice Coed Doubles',bracket_order:2,old_tokens:['Bonilla'],new_players:[['Erik John','Sales'],['Francis Jay','Agtas']]},
  {category:'Low Novice Mixed Doubles',bracket_order:2,old_tokens:['Ulanday'],new_players:[['Christine','Souribio'],['Justin Miko','Benedicto']]},
];

async function getImportTournaments(pool) { const [rows]=await pool.execute('SELECT tournament_id,tournament_name,start_date FROM tournaments ORDER BY created_at DESC,tournament_id DESC');return rows; }
function getToken(req,key){if(!req.session[key])req.session[key]=crypto.randomBytes(24).toString('hex');return req.session[key];}
function fullNameParts(fullName,strict=false){const parts=String(fullName).trim().split(/\s+/);const last=parts.pop()||'';const first=parts.join(' ').trim();if(strict&&(!first||!last))throw new Error(`Could not separate the code/name safely for “${fullName}”.`);return {first:first||last,last:first?last:''};}

async function addOrFindPlayer(db,fullName,{strict=false,gender=null}={}){
  const parts=fullNameParts(fullName,strict);
  const [found]=await db.execute('SELECT player_id FROM players WHERE LOWER(TRIM(first_name))=LOWER(?) AND LOWER(TRIM(COALESCE(last_name,\'\')))=LOWER(?) ORDER BY player_id LIMIT 1',[parts.first,parts.last]);
  if(found.length)return {id:Number(found[0].player_id),created:false};
  const [insert]=await db.execute('INSERT INTO players(first_name,last_name,gender,contact_number) VALUES(?,?,?,NULL)',[parts.first,parts.last,gender]);return {id:Number(insert.insertId),created:true};
}

async function getCategory(db,tournamentId,name,create=true){
  const [rows]=await db.execute('SELECT category_id,category_type FROM categories WHERE tournament_id=? AND LOWER(TRIM(category_name))=LOWER(?) LIMIT 1',[tournamentId,name]);
  if(rows.length)return rows[0];if(!create)return null;
  const [result]=await db.execute("INSERT INTO categories(tournament_id,category_name,category_type,game_format) VALUES(?,?,'Doubles','Round Robin + Elimination')",[tournamentId,name]);return {category_id:Number(result.insertId),category_type:'Doubles',created:true};
}
async function getBracket(db,categoryId,letter,order){
  const name=`Bracket ${letter}`;const [rows]=await db.execute('SELECT bracket_id FROM brackets WHERE category_id=? AND LOWER(TRIM(bracket_name))=LOWER(?) LIMIT 1',[categoryId,name]);
  if(rows.length)return Number(rows[0].bracket_id);
  const [insert]=await db.execute('INSERT INTO brackets(category_id,bracket_name,bracket_order) VALUES(?,?,?)',[categoryId,name,order]);return Number(insert.insertId);
}
async function findEntry(db,categoryId,name){const [rows]=await db.execute('SELECT entry_id,team_id FROM tournament_entries WHERE category_id=? AND LOWER(TRIM(entry_name))=LOWER(?) LIMIT 1',[categoryId,name]);return rows[0]||null;}
async function registerTeam(db,categoryId,firstName,secondName,{strict=false}={}){
  const name=`${firstName} / ${secondName}`;
  const existing=await findEntry(db,categoryId,name);if(existing)return {id:Number(existing.entry_id),reused:true,createdTeam:false,createdPlayers:0};
  const first=await addOrFindPlayer(db,firstName,{strict});const second=await addOrFindPlayer(db,secondName,{strict});
  if(first.id===second.id)throw new Error(`Cannot register “${name}”: the pair contains the same player twice.`);
  const [conflicts]=await db.execute(`SELECT te.entry_name FROM tournament_entries te JOIN team_members tm ON tm.team_id=te.team_id WHERE te.category_id=? AND te.registration_status='Registered' AND tm.player_id IN (?,?) LIMIT 1`,[categoryId,first.id,second.id]);
  if(conflicts.length)throw new Error(`Cannot register “${name}”: one or both players are already registered in this category as “${conflicts[0].entry_name}”.`);
  const [team]=await db.execute('INSERT INTO teams(team_name) VALUES(?)',[name]);const teamId=Number(team.insertId);
  await db.execute('INSERT INTO team_members(team_id,player_id) VALUES(?,?),(?,?)',[teamId,first.id,teamId,second.id]);
  const [entry]=await db.execute("INSERT INTO tournament_entries(category_id,entry_type,team_id,entry_name,registration_status) VALUES(?,'Team',?,?,'Registered')",[categoryId,teamId,name]);
  return {id:Number(entry.insertId),reused:false,createdTeam:true,createdPlayers:Number(first.created)+Number(second.created)};
}
async function getRosterMatchCount(db,categoryId){const [[row]]=await db.execute('SELECT COUNT(*) AS total FROM matches WHERE category_id=?',[categoryId]);return Number(row.total);}
async function createRoundRobin(db,categoryId,bracketId,entryIds,startNumber){let matchNo=startNumber;for(let i=0;i<entryIds.length;i++)for(let j=i+1;j<entryIds.length;j++){matchNo++;await db.execute("INSERT INTO matches(category_id,bracket_id,round_name,match_number,entry1_id,entry2_id,match_status) VALUES(?,?,'Round Robin',?,?,?,'Pending')",[categoryId,bracketId,matchNo,entryIds[i],entryIds[j]]);}return matchNo;}

async function findDepedTarget(db,change){
  const [rows]=await db.execute(`SELECT DISTINCT te.entry_id,te.team_id,te.entry_name,t.team_name,c.category_id,c.category_name,b.bracket_name,b.bracket_order FROM tournament_entries te JOIN categories c ON c.category_id=te.category_id JOIN tournaments tr ON tr.tournament_id=c.tournament_id JOIN teams t ON t.team_id=te.team_id JOIN matches m ON (m.entry1_id=te.entry_id OR m.entry2_id=te.entry_id) JOIN brackets b ON b.bracket_id=m.bracket_id WHERE tr.tournament_name='DEPED TOURNAMENT' AND c.category_name=? AND b.bracket_order=? AND LOWER(m.round_name) LIKE '%round robin%' AND te.entry_type='Team'`,[change.category,change.bracket_order]);
  const targets=rows.filter(row=>change.old_tokens.every(token=>`${row.entry_name} ${row.team_name}`.toLowerCase().includes(token.toLowerCase())));
  if(targets.length!==1)throw new Error(`Expected exactly one matching team in ${change.category} Bracket B, but found ${targets.length}. Check the current team name and bracket.`);
  return targets[0];
}
async function getDepedPreview(pool){
  const preview=[];
  for(const change of depedTeamChanges){
    const row=await findDepedTarget(pool,change);
    const [members]=await pool.execute('SELECT p.first_name,p.last_name FROM team_members tm JOIN players p ON p.player_id=tm.player_id WHERE tm.team_id=? ORDER BY p.player_id',[row.team_id]);
    const newName=change.new_players.map(([first,last])=>`${first} ${last}`).join(' / ');preview.push({row,members,newName});
  }
  return preview;
}

module.exports = function registerImportRoutes(app,{pool,transaction}){
  app.get('/import_bfp_roster.php',async(req,res,next)=>{try{res.render('roster-import',{page:'workspace',title:'BFP Roster Import',kind:'bfp',tournamentId:positiveInt(req.query.tournament_id,positiveInt(req.session.active_tournament_id)),tournaments:await getImportTournaments(pool),groups:rosterData.bfp,token:getToken(req,'bfp_import_token'),errors:[],summary:null,selectedTournamentId:positiveInt(req.query.tournament_id),success:''});}catch(error){next(error);}});
  app.post('/import_bfp_roster.php',async(req,res,next)=>{
    const selectedTournamentId=positiveInt(req.body.tournament_id);let summary=null;let success='';const errors=[];let tournaments;
    try{
      if(req.body.csrf_token!==req.session.bfp_import_token)throw new Error('Security token expired. Refresh the page and try again.');
      if(req.body.confirm_import!=='YES')throw new Error('Please confirm the import.');
      const [[tournament]]=await pool.execute('SELECT tournament_id,tournament_name FROM tournaments WHERE tournament_id=?',[selectedTournamentId]);if(!tournament)throw new Error('Select a valid BFP tournament.');if(!tournament.tournament_name.toLowerCase().includes('bfp'))throw new Error('The selected tournament name does not contain “BFP”. Select the correct tournament.');
      summary=await transaction(async db=>{
        let categoriesCreated=0,bracketsCreated=0,playersCreated=0,teamsCreated=0,reusedEntries=0,matchesCreated=0;const groupSummary={};
        for(const [categoryName,groups] of Object.entries(rosterData.bfp)){
          let category=await getCategory(db,selectedTournamentId,categoryName);if(category.created)categoriesCreated++;else if(category.category_type!=='Doubles')throw new Error(`Category “${categoryName}” already exists but is not configured as Doubles.`);
          const categoryId=Number(category.category_id);if(await getRosterMatchCount(db,categoryId))throw new Error(`Category “${categoryName}” already has matches. Import stopped to protect its existing scores, brackets, and schedules.`);
          const expected=new Set(Object.values(groups).flat().map(pair=>`${pair[0]} / ${pair[1]}`.toLocaleLowerCase()));const [existing]=await db.execute("SELECT entry_name FROM tournament_entries WHERE category_id=? AND registration_status='Registered'",[categoryId]);
          for(const entry of existing)if(!expected.has(String(entry.entry_name).trim().toLocaleLowerCase()))throw new Error(`Category “${categoryName}” already contains a team not listed in this roster (“${entry.entry_name}”).`);
          if(existing.length>expected.size)throw new Error(`Category “${categoryName}” contains more registered entries than this roster.`);
          let matchNo=0;groupSummary[categoryName]={};
          for(const [letter,pairs] of Object.entries(groups)){
            const bracketName=`Bracket ${letter}`;const before=await db.execute('SELECT bracket_id FROM brackets WHERE category_id=? AND LOWER(TRIM(bracket_name))=LOWER(?) LIMIT 1',[categoryId,bracketName]);const bracketId=await getBracket(db,categoryId,letter,letter==='A'?1:2);if(!before[0].length)bracketsCreated++;
            const entries=[];for(const pair of pairs){const result=await registerTeam(db,categoryId,pair[0],pair[1],{strict:true});entries.push(result.id);if(result.reused)reusedEntries++;else{teamsCreated++;playersCreated+=result.createdPlayers;}}
            if(entries.length!==6)throw new Error(`${categoryName} ${bracketName} must contain exactly 6 teams; found ${entries.length}.`);
            matchNo=await createRoundRobin(db,categoryId,bracketId,entries,matchNo);matchesCreated+=15;groupSummary[categoryName][bracketName]={teams:entries.length,round_robin_matches:15};
          }
        }
        return {tournament:tournament.tournament_name,categories_created:categoriesCreated,brackets_created:bracketsCreated,new_player_records:playersCreated,new_teams:teamsCreated,existing_entries_reused:reusedEntries,round_robin_matches_created:matchesCreated,groups:groupSummary};
      });
      success='BFP roster imported successfully. Verify the categories and brackets before scheduling.';req.session.active_tournament_id=selectedTournamentId;
    }catch(error){errors.push(error.message);}
    try{tournaments=await getImportTournaments(pool);res.status(errors.length?422:200).render('roster-import',{page:'workspace',title:'BFP Roster Import',kind:'bfp',tournamentId:selectedTournamentId,tournaments,groups:rosterData.bfp,token:getToken(req,'bfp_import_token'),errors,summary,success,selectedTournamentId});}catch(error){next(error);}
  });

  app.get('/import_battle_of_paddles.php',async(req,res,next)=>{try{res.render('roster-import',{page:'workspace',title:'Battle of the Paddles Import',kind:'battle',tournamentId:positiveInt(req.query.tournament_id,positiveInt(req.session.active_tournament_id)),tournaments:await getImportTournaments(pool),groups:rosterData.battle,token:getToken(req,'botp_import_token'),errors:[],summary:null,selectedTournamentId:positiveInt(req.query.tournament_id),success:''});}catch(error){next(error);}});
  app.post('/import_battle_of_paddles.php',async(req,res,next)=>{
    const selectedTournamentId=positiveInt(req.body.tournament_id);let summary=null;let success='';const errors=[];let tournaments;
    try{
      if(req.body.csrf_token!==req.session.botp_import_token)throw new Error('Security token expired. Refresh the page and try again.');if(req.body.confirm_import!=='YES')throw new Error('Please confirm the import.');
      const [[tournament]]=await pool.execute('SELECT tournament_id,tournament_name FROM tournaments WHERE tournament_id=?',[selectedTournamentId]);if(!tournament)throw new Error('Select a valid tournament.');
      summary=await transaction(async db=>{
        let categoryCount=0,bracketCount=0,createdTeams=0,reusedEntries=0,createdPlayers=0,matchCount=0;const groupSummary={};
        for(const [categoryName,groups] of Object.entries(rosterData.battle)){
          let category=await getCategory(db,selectedTournamentId,categoryName);if(category.category_type!=='Doubles')throw new Error(`Category “${categoryName}” already exists but is not configured as Doubles.`);categoryCount++;
          const categoryId=Number(category.category_id);if(await getRosterMatchCount(db,categoryId))throw new Error(`Category “${categoryName}” already has matches. Import stopped to protect existing brackets, scores, and schedules.`);
          let matchNo=0;let order=0;groupSummary[categoryName]={};
          for(const [letter,pairs] of Object.entries(groups)){
            order++;const bracketName=`Bracket ${letter}`;const before=await db.execute('SELECT bracket_id FROM brackets WHERE category_id=? AND LOWER(TRIM(bracket_name))=LOWER(?) LIMIT 1',[categoryId,bracketName]);const bracketId=await getBracket(db,categoryId,letter,order);if(!before[0].length)bracketCount++;
            const entries=[];for(const pair of pairs){const result=await registerTeam(db,categoryId,pair[0],pair[1]);entries.push(result.id);if(result.reused)reusedEntries++;else{createdTeams++;createdPlayers+=result.createdPlayers;}}
            const beforeMatches=matchNo;matchNo=await createRoundRobin(db,categoryId,bracketId,entries,matchNo);const created=matchNo-beforeMatches;matchCount+=created;groupSummary[categoryName][bracketName]={teams:entries.length,round_robin_matches:created};
          }
        }
        return {tournament:tournament.tournament_name,categories_created_or_reused:categoryCount,brackets_created_or_reused:bracketCount,new_teams_created:createdTeams,existing_entries_reused:reusedEntries,new_player_records:createdPlayers,round_robin_matches_created:matchCount,groups:groupSummary};
      });
      success='Battle of the Paddles teams and Round Robin fixtures imported successfully.';req.session.active_tournament_id=selectedTournamentId;
    }catch(error){errors.push(error.message);}
    try{tournaments=await getImportTournaments(pool);res.status(errors.length?422:200).render('roster-import',{page:'workspace',title:'Battle of the Paddles Import',kind:'battle',tournamentId:selectedTournamentId,tournaments,groups:rosterData.battle,token:getToken(req,'botp_import_token'),errors,summary,success,selectedTournamentId});}catch(error){next(error);}
  });

  app.get('/import_deped_tournament.php',(req,res)=>res.render('deped-import',{page:'workspace',title:'DEPED Tournament Import',summary:null,success:'',errors:[],token:getToken(req,'deped_import_token')}));
  app.post('/import_deped_tournament.php',async(req,res,next)=>{
    try{
      if(req.body.csrf_token!==req.session.deped_import_token)throw new Error('Security token expired. Refresh the page and try again.');
      if(req.body.confirm_import!=='YES')throw new Error('Please confirm the import.');
      const [[existing]]=await pool.execute('SELECT tournament_id FROM tournaments WHERE tournament_name=? LIMIT 1',['DEPED TOURNAMENT']);if(existing)throw new Error('A tournament named DEPED TOURNAMENT already exists. Delete the previous test tournament from Tournament Setup only if you intentionally want to start over.');
      const summary=await transaction(async db=>{
        const [tour]=await db.execute("INSERT INTO tournaments(tournament_name,number_of_days,start_date,end_date,number_of_courts,status) VALUES(?,1,'2026-11-22','2026-11-22',4,'Registration')",['DEPED TOURNAMENT']);const tournamentId=Number(tour.insertId);
        for(let i=1;i<=4;i++)await db.execute('INSERT INTO courts(tournament_id,court_name,is_active) VALUES(?,?,1)',[tournamentId,`Court ${i}`]);
        let categoryCount=0,teamCount=0,playerSlots=0,bracketCount=0,matchCount=0;
        for(const [categoryName,categoryData] of Object.entries(depedData)){
          const [cat]=await db.execute("INSERT INTO categories(tournament_id,category_name,category_type,game_format) VALUES(?,?,?,'Round Robin + Elimination')",[tournamentId,categoryName,categoryData.type||'Doubles']);const categoryId=Number(cat.insertId);categoryCount++;let matchNo=0;
          let groupOrder=0;
          for(const [letter,names] of Object.entries(categoryData.groups||{})){
            groupOrder++;bracketCount++;
            const [bracket]=await db.execute('INSERT INTO brackets(category_id,bracket_name,bracket_order) VALUES(?,?,?)',[categoryId,`Bracket ${letter}`,groupOrder]);const bracketId=Number(bracket.insertId);const entries=[];
            for(const teamName of names){const parts=String(teamName).split('/',2);if(parts.length!==2)throw new Error(`Invalid doubles entry: ${teamName}`);const ids=[];
              for(const rawName of parts){const words=rawName.trim().replace(/\s+/g,' ').split(' ');const last=words.pop();const first=words.join(' ')||last;const lastName=words.length?last:'';let gender=null;if(categoryName.toLowerCase().includes("women's"))gender='Female';else if(categoryName.toLowerCase().includes("men's"))gender='Male';const [found]=await db.execute('SELECT player_id FROM players WHERE first_name=? AND last_name=? AND ((gender IS NULL AND ? IS NULL) OR gender=?) LIMIT 1',[first,lastName,gender,gender]);let playerId;if(found.length)playerId=Number(found[0].player_id);else{const [p]=await db.execute('INSERT INTO players(first_name,last_name,gender) VALUES(?,?,?)',[first,lastName,gender]);playerId=Number(p.insertId);}ids.push(playerId);playerSlots++;}
              const [team]=await db.execute('INSERT INTO teams(team_name) VALUES(?)',[teamName]);const teamId=Number(team.insertId);await db.execute('INSERT INTO team_members(team_id,player_id) VALUES(?,?),(?,?)',[teamId,ids[0],teamId,ids[1]]);const [entry]=await db.execute("INSERT INTO tournament_entries(category_id,entry_type,team_id,entry_name,registration_status) VALUES(?,'Team',?,?,'Registered')",[categoryId,teamId,teamName]);entries.push(Number(entry.insertId));teamCount++;
            }
            for(let i=0;i<entries.length;i++)for(let j=i+1;j<entries.length;j++){await db.execute("INSERT INTO matches(category_id,bracket_id,round_name,match_number,entry1_id,entry2_id,match_status) VALUES(?,?,'Round Robin',?,?,?,'Pending')",[categoryId,bracketId,++matchNo,entries[i],entries[j]]);matchCount++;}
          }
        }
        return {tournament_id:tournamentId,categories:categoryCount,groups:bracketCount,teams:teamCount,players_created_or_reused:playerSlots,round_robin_matches:matchCount};
      });
      req.session.active_tournament_id=summary.tournament_id;return res.render('deped-import',{page:'workspace',title:'DEPED Tournament Import',summary,success:'DEPED TOURNAMENT imported successfully.',errors:[],token:getToken(req,'deped_import_token')});
    }catch(error){return res.status(422).render('deped-import',{page:'workspace',title:'DEPED Tournament Import',summary:null,success:'',errors:[error.message],token:getToken(req,'deped_import_token')});}
  });

  app.get('/apply_deped_team_changes.php',async(req,res,next)=>{
    try{const preview=await getDepedPreview(pool);res.render('deped-team-changes',{page:'workspace',title:'DEPED Team Updates',preview,errors:[],success:''});}
    catch(error){res.status(422).render('deped-team-changes',{page:'workspace',title:'DEPED Team Updates',preview:[],errors:[error.message],success:''});}
  });
  app.post('/apply_deped_team_changes.php',async(req,res,next)=>{
    try{
      if(req.body.confirm_apply!=='1')throw new Error('Confirm both team changes before applying them.');
      await transaction(async db=>{
        for(const change of depedTeamChanges){
          const target=await findDepedTarget(db,change);const playerIds=[];
          for(const [first,last] of change.new_players){const [rows]=await db.execute('SELECT player_id FROM players WHERE LOWER(TRIM(first_name))=LOWER(?) AND LOWER(TRIM(last_name))=LOWER(?) ORDER BY player_id LIMIT 1',[first,last]);if(rows.length)playerIds.push(Number(rows[0].player_id));else{const [insert]=await db.execute('INSERT INTO players(first_name,last_name,gender,contact_number) VALUES(?,?,NULL,NULL)',[first,last]);playerIds.push(Number(insert.insertId));}}
          if(playerIds[0]===playerIds[1])throw new Error('The replacement pair must contain two different players.');
          const [duplicate]=await db.execute(`SELECT COUNT(*) AS total FROM tournament_entries te JOIN team_members tm ON tm.team_id=te.team_id WHERE te.category_id=? AND te.entry_id<>? AND te.registration_status='Registered' AND tm.player_id IN (?,?)`,[target.category_id,target.entry_id,...playerIds]);
          if(Number(duplicate[0].total))throw new Error(`One of the replacement players is already registered in ${change.category}. No changes were committed.`);
          const newName=change.new_players.map(([first,last])=>`${first} ${last}`).join(' / ');
          await db.execute('DELETE FROM team_members WHERE team_id=?',[target.team_id]);await db.execute('INSERT INTO team_members(team_id,player_id) VALUES(?,?),(?,?)',[target.team_id,playerIds[0],target.team_id,playerIds[1]]);await db.execute('UPDATE tournament_entries SET entry_name=? WHERE entry_id=?',[newName,target.entry_id]);await db.execute('UPDATE teams SET team_name=? WHERE team_id=?',[newName,target.team_id]);
        }
      });
      return res.render('deped-team-changes',{page:'workspace',title:'DEPED Team Updates',preview:[],errors:[],success:'Both DEPED Tournament teams were successfully updated. Existing matchups, match IDs, scores, and schedules were preserved.'});
    }catch(error){try{const preview=await getDepedPreview(pool);res.status(422).render('deped-team-changes',{page:'workspace',title:'DEPED Team Updates',preview,errors:[error.message],success:''});}catch(renderError){next(renderError);}}
  });
};
