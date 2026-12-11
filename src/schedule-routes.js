const { positiveInt } = require('./helpers');

function bracketLetter(order) {
  let n = Math.max(1, Number(order) || 1);
  let label = '';
  while (n > 0) { n--; label = String.fromCharCode(65 + (n % 26)) + label; n = Math.floor(n / 26); }
  return label;
}

async function loadSchedulePage(req, pool) {
  const [tournaments] = await pool.execute('SELECT tournament_id,tournament_name,number_of_days,start_date FROM tournaments ORDER BY start_date DESC,tournament_id DESC');
  let tournamentId = positiveInt(req.query.tournament_id, positiveInt(req.body?.tournament_id, positiveInt(req.session.active_tournament_id)));
  if (!tournaments.some((item) => Number(item.tournament_id) === tournamentId)) tournamentId = Number(tournaments[0]?.tournament_id || 0);
  if (tournamentId) req.session.active_tournament_id = tournamentId;
  const tournament = tournaments.find((item) => Number(item.tournament_id) === tournamentId) || null;
  const [categories] = tournament ? await pool.execute('SELECT category_id,category_name,game_format FROM categories WHERE tournament_id=? ORDER BY category_name', [tournamentId]) : [[]];
  const categoryId = positiveInt(req.query.category_id, positiveInt(req.body?.category_id));
  const category = categories.find((item) => Number(item.category_id) === categoryId) || null;
  const [courts] = tournament ? await pool.execute('SELECT court_id,court_name FROM courts WHERE tournament_id=? AND is_active=1 ORDER BY court_name', [tournamentId]) : [[]];
  const [bracketOptions] = category ? await pool.execute(`SELECT DISTINCT m.bracket_id,b.bracket_name,b.bracket_order FROM matches m LEFT JOIN brackets b ON b.bracket_id=m.bracket_id WHERE m.category_id=? ORDER BY COALESCE(b.bracket_order,m.bracket_id),m.bracket_id`, [categoryId]) : [[]];
  const assignmentBody = req.body?.bracket_courts || {};
  const bracketCourtAssignments = {};
  bracketOptions.forEach((bracket, index) => {
    const id = Number(bracket.bracket_id || 0);
    const posted = Array.isArray(assignmentBody[id]) ? assignmentBody[id] : assignmentBody[id] == null ? [] : [assignmentBody[id]];
    bracketCourtAssignments[id] = posted.length ? [...new Set(posted.map(Number).filter(Boolean))] : courts.length ? [Number(courts[index % courts.length].court_id)] : [];
  });
  let schedules = [];
  if (category) {
    [schedules] = await pool.execute(`SELECT ms.schedule_id,ms.tournament_day,ms.schedule_order,ms.scheduled_start,ms.scheduled_end,ms.court_id,c.court_name,m.match_id,m.bracket_id,b.bracket_name,b.bracket_order,m.round_name,m.match_number,m.match_status,m.entry1_id,m.entry2_id,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name
      FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id LEFT JOIN brackets b ON b.bracket_id=m.bracket_id JOIN courts c ON c.court_id=ms.court_id LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id
      WHERE cat.tournament_id=? AND m.category_id=? ORDER BY ms.tournament_day,COALESCE(m.bracket_id,0),ms.schedule_order,c.court_name`, [tournamentId, categoryId]);
  }
  const today = new Date().toISOString().slice(0, 10);
  const requestedDate = String(req.body?.game_date || req.query.game_date || tournament?.start_date || today);
  const gameDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : (tournament?.start_date || today);
  const grouped = new Map();
  for (const row of schedules) { const key = Number(row.bracket_id || 0); if (!grouped.has(key)) grouped.set(key, []); grouped.get(key).push(row); }
  const bracketCards = [...grouped.entries()].map(([bracketId, rows]) => ({
    bracketId,
    label: bracketLetter(bracketOptions.find((item) => Number(item.bracket_id || 0) === bracketId)?.bracket_order || (bracketOptions.findIndex((item) => Number(item.bracket_id || 0) === bracketId) + 1)),
    rows,
    assignedCourts: [...new Set(rows.map((row) => Number(row.court_id)))],
  }));
  const success = req.session.scheduleFlash || '';
  delete req.session.scheduleFlash;
  return { page: 'schedule', title: 'Schedule & Courts', tournamentId, tournaments, tournament, categories, categoryId, category, courts, bracketOptions, bracketCourtAssignments, schedules, bracketCards, gameDate, numberOfDays: Math.max(1, Number(tournament?.number_of_days || 1)), success, errors: [] };
}

async function rebuildScheduleWaves(connection, tournamentId) {
  const [rows] = await connection.execute(`SELECT ms.schedule_id,ms.tournament_day,ms.court_id,m.entry1_id,m.entry2_id
    FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id
    WHERE cat.tournament_id=? ORDER BY ms.tournament_day,ms.schedule_order,ms.schedule_id`, [tournamentId]);
  if (!rows.length) return;
  const entryIds = [...new Set(rows.flatMap((row) => [Number(row.entry1_id || 0), Number(row.entry2_id || 0)]).filter(Boolean))];
  const participants = new Map();
  if (entryIds.length) {
    const [entries] = await connection.query(`SELECT te.entry_id,te.entry_type,te.player_id,tm.player_id AS member_player_id FROM tournament_entries te LEFT JOIN team_members tm ON tm.team_id=te.team_id WHERE te.entry_id IN (${entryIds.map(() => '?').join(',')})`, entryIds);
    for (const entry of entries) { if (!participants.has(Number(entry.entry_id))) participants.set(Number(entry.entry_id), new Set()); const playerId = Number(entry.entry_type === 'Team' ? entry.member_player_id : entry.player_id); if (playerId) participants.get(Number(entry.entry_id)).add(playerId); }
  }
  const byDay = new Map();
  for (const row of rows) { const day = String(row.tournament_day); if (!byDay.has(day)) byDay.set(day, []); byDay.get(day).push(row); }
  for (const dayRows of byDay.values()) {
    const waves = [];
    for (const row of dayRows) {
      const playerIds = new Set([...(participants.get(Number(row.entry1_id || 0)) || []), ...(participants.get(Number(row.entry2_id || 0)) || [])]);
      const courtId = Number(row.court_id); let waveIndex = 0;
      while (waves[waveIndex] && ([...playerIds].some((id) => waves[waveIndex].players.has(id)) || waves[waveIndex].courts.has(courtId))) waveIndex++;
      waves[waveIndex] ||= { players: new Set(), courts: new Set() };
      for (const id of playerIds) waves[waveIndex].players.add(id);
      waves[waveIndex].courts.add(courtId);
      await connection.execute('UPDATE match_schedules SET schedule_order=? WHERE schedule_id=?', [waveIndex + 1, row.schedule_id]);
    }
  }
}

module.exports = function registerScheduleRoutes(app, { pool, transaction }) {
  app.get('/schedule.php', async (req, res, next) => {
    try { res.render('schedule', await loadSchedulePage(req, pool)); } catch (error) { next(error); }
  });
  app.post('/schedule.php', async (req, res, next) => {
    const tournamentId = positiveInt(req.body.tournament_id);
    const categoryId = positiveInt(req.body.category_id);
    const action = String(req.body.action || '');
    const gameDate = String(req.body.game_date || '');
    try {
      const [[category]] = await pool.execute('SELECT category_id,tournament_id FROM categories WHERE category_id=? AND tournament_id=?', [categoryId, tournamentId]);
      if (!category) throw new Error('Choose a valid tournament and category.');
      const [courts] = await pool.execute('SELECT court_id,court_name FROM courts WHERE tournament_id=? AND is_active=1 ORDER BY court_name', [tournamentId]);
      const activeIds = courts.map((court) => Number(court.court_id));
      const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value;
      if (action === 'assign_bracket_courts') {
        const bracketValue = Number(req.body.bracket_id);
        const bracketId = Number.isInteger(bracketValue) && bracketValue >= 0 ? bracketValue : -1;
        const raw = req.body.bracket_courts;
        const selected = [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map(Number).filter(Boolean))];
        if (bracketId < 0 || !selected.length || selected.some((id) => !activeIds.includes(id))) throw new Error('Select at least one active court for this bracket.');
        const [matches] = await pool.execute(`SELECT match_id FROM matches WHERE category_id=? AND (bracket_id=? OR (bracket_id IS NULL AND ?=0)) ORDER BY CASE WHEN LOWER(round_name) LIKE '%round robin%' THEN 1 ELSE 2 END,match_number,match_id`, [categoryId, bracketId, bracketId]);
        if (!matches.length) throw new Error('The selected bracket has no matches.');
        await transaction(async (db) => {
          for (let i = 0; i < matches.length; i++) {
            const id = Number(matches[i].match_id); const courtId = selected[i % selected.length];
            const [[schedule]] = await db.execute('SELECT schedule_id FROM match_schedules WHERE match_id=?', [id]);
            if (schedule) await db.execute('UPDATE match_schedules SET court_id=?,is_manual_override=1 WHERE match_id=?', [courtId, id]);
            else await db.execute(`INSERT INTO match_schedules(match_id,tournament_day,scheduled_start,scheduled_end,court_id,schedule_order,is_manual_override) VALUES(?,?,'00:00:00','00:00:00',?,?,1)`, [id, gameDate || new Date().toISOString().slice(0, 10), courtId, i + 1]);
            await db.execute("UPDATE matches SET match_status='Scheduled' WHERE match_id=? AND match_status IN ('Pending','Ready')", [id]);
          }
          await rebuildScheduleWaves(db, tournamentId);
        });
        req.session.scheduleFlash = `${matches.length} match(es) in this bracket distributed across ${selected.length} selected court(s). Matchups and scores were preserved.`;
      } else if (action === 'delete_bracket_schedule') {
        const bracketId = positiveInt(req.body.bracket_id);
        const [[{ total }]] = await pool.execute('SELECT COUNT(*) AS total FROM matches WHERE category_id=? AND (bracket_id=? OR (bracket_id IS NULL AND ?=0))', [categoryId, bracketId, bracketId]);
        if (!total) throw new Error('The selected bracket was not found.');
        await transaction(async (db) => { await db.execute("DELETE ms FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id WHERE m.category_id=? AND (m.bracket_id=? OR (m.bracket_id IS NULL AND ?=0)) AND m.match_status IN ('Pending','Ready','Scheduled')", [categoryId, bracketId, bracketId]); await db.execute("UPDATE matches SET match_status='Pending' WHERE category_id=? AND (bracket_id=? OR (bracket_id IS NULL AND ?=0)) AND match_status IN ('Ready','Scheduled')", [categoryId, bracketId, bracketId]); });
        req.session.scheduleFlash = 'Bracket schedule assignments removed. The generated matches remain available to schedule again.';
      } else if (action === 'update_schedule_date') {
        if (!isDate(gameDate)) throw new Error('Choose a valid game date.');
        const [result] = await pool.execute('UPDATE match_schedules ms JOIN matches m ON m.match_id=ms.match_id SET ms.tournament_day=? WHERE m.category_id=?', [gameDate, categoryId]);
        req.session.scheduleFlash = `Game date updated for ${result.affectedRows} scheduled match(es).`;
      } else if (action === 'delete_all_schedule') {
        await transaction(async (db) => { await db.execute("DELETE ms FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id WHERE m.category_id=? AND m.match_status IN ('Pending','Ready','Scheduled')", [categoryId]); await db.execute("UPDATE matches SET match_status='Pending' WHERE category_id=? AND match_status IN ('Ready','Scheduled')", [categoryId]); });
        req.session.scheduleFlash = 'All schedule assignments for this category were removed. Generated matchups remain.';
      } else if (action === 'auto_schedule') {
        if (!courts.length) throw new Error('No active courts are configured for this tournament.');
        if (!isDate(gameDate)) throw new Error('Please choose a valid game date.');
        const [options] = await pool.execute('SELECT DISTINCT m.bracket_id FROM matches m WHERE m.category_id=?', [categoryId]);
        const assignments = req.body.bracket_courts || {};
        const courtByBracket = new Map();
        for (let i = 0; i < options.length; i++) {
          const id = Number(options[i].bracket_id || 0); const raw = assignments[id];
          const chosen = [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : courts.length ? [courts[i % courts.length].court_id] : []).map(Number).filter(Boolean))];
          if (!chosen.length || chosen.some((courtId) => !activeIds.includes(courtId))) throw new Error('Select at least one active court for every bracket.');
          courtByBracket.set(id, chosen);
        }
        let [matches] = await pool.execute(`SELECT m.match_id,m.bracket_id,m.round_name,m.match_number,m.entry1_id,m.entry2_id FROM matches m LEFT JOIN match_schedules ms ON ms.match_id=m.match_id WHERE m.category_id=? AND m.match_status IN ('Pending','Ready','Scheduled') AND ms.schedule_id IS NULL ORDER BY COALESCE(m.bracket_id,0),CASE WHEN LOWER(m.round_name) LIKE '%round robin%' THEN 1 WHEN LOWER(m.round_name) LIKE '%quarter%' THEN 2 WHEN LOWER(m.round_name) LIKE '%semi%' THEN 3 WHEN LOWER(m.round_name) LIKE '%final%' THEN 4 ELSE 5 END,m.match_number,m.match_id`, [categoryId]);
        const byBracket = new Map(); for (const match of matches) { const id = Number(match.bracket_id || 0); if (!byBracket.has(id)) byBracket.set(id, []); byBracket.get(id).push(match); }
        matches = [];
        for (const group of byBracket.values()) {
          const remaining = [...group]; const recent = [];
          while (remaining.length) {
            let index = remaining.findIndex((candidate) => {
              const ids = [candidate.entry1_id, candidate.entry2_id].filter(Boolean).map(String);
              const lastConflict = recent.length && ids.some((id) => recent[recent.length - 1].includes(id));
              const third = recent.length >= 2 && ids.some((id) => recent.slice(-2).every((past) => past.includes(id)));
              return !lastConflict && !third;
            });
            if (index < 0) index = 0;
            const [chosen] = remaining.splice(index, 1); recent.push([chosen.entry1_id, chosen.entry2_id].filter(Boolean).map(String)); if (recent.length > 2) recent.shift(); matches.push(chosen);
          }
        }
        await transaction(async (db) => {
          const counters = new Map();
          for (let index = 0; index < matches.length; index++) {
            const match = matches[index]; const bracketId = Number(match.bracket_id || 0); const assigned = courtByBracket.get(bracketId) || [];
            if (!assigned.length) throw new Error('No court selected for a bracket.');
            const count = counters.get(bracketId) || 0; const courtId = assigned[count % assigned.length]; counters.set(bracketId, count + 1);
            await db.execute(`INSERT INTO match_schedules(match_id,tournament_day,scheduled_start,scheduled_end,court_id,schedule_order,is_manual_override) VALUES(?,?,'00:00:00','00:00:00',?,?,0)`, [match.match_id, gameDate, courtId, index + 1]);
            await db.execute("UPDATE matches SET match_status='Scheduled' WHERE match_id=?", [match.match_id]);
          }
          await rebuildScheduleWaves(db, tournamentId);
        });
        req.session.scheduleFlash = `${matches.length} match(es) scheduled for ${new Date(`${gameDate}T00:00:00`).toLocaleDateString('en-US',{weekday:'long',year:'numeric',month:'long',day:'numeric'})} with multi-court bracket assignments and player-conflict protection. Existing schedules were preserved.`;
      } else throw new Error('Unknown schedule action.');
      return res.redirect(`/schedule.php?tournament_id=${tournamentId}&category_id=${categoryId}&game_date=${encodeURIComponent(gameDate || '')}`);
    } catch (error) {
      try { const data = await loadSchedulePage(req, pool); data.errors = [error.message]; return res.status(422).render('schedule', data); } catch (renderError) { next(renderError); }
    }
  });
};
