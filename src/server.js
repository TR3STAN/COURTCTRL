require('dotenv').config();
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const ExcelJS = require('exceljs');
const fs = require('node:fs');
const path = require('node:path');
const { pool, transaction } = require('./db');
const { positiveInt, escapeHtml } = require('./helpers');
const { rankRoundRobinRows, buildEliminationPlacements } = require('./standings');
const registerScoringRoutes = require('./scoring-routes');
const registerScheduleRoutes = require('./schedule-routes');
const registerScheduleExportRoutes = require('./schedule-export-routes');
const registerFixedScheduleRoutes = require('./fixed-schedule-routes');
const registerImportRoutes = require('./import-routes');
const uploadWorkbook = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req,file,done) => path.extname(file.originalname).toLowerCase()==='.xlsx' ? done(null,true) : done(new Error('Please upload an .xlsx Excel workbook.')) });

const app = express();
const root = path.resolve(__dirname, '..');
app.set('view engine', 'ejs');
app.set('views', path.join(root, 'views'));
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(express.json({ limit: '20mb' }));
// Express 5 leaves req.body undefined when a request has no parsed body (such as a GET).
// Route handlers read from req.body for both GET defaults and submitted form data.
app.use((req, _res, next) => {
  req.body ||= {};
  next();
});
app.use(session({
  name: 'courtctrl.sid',
  secret: process.env.SESSION_SECRET || 'development-only-change-this-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 1000 * 60 * 60 * 12 },
}));
app.use('/assets', express.static(path.join(root, 'assets'), { maxAge: process.env.NODE_ENV === 'production' ? '1d' : 0 }));
app.locals.iconsSprite = fs.readFileSync(path.join(root, 'assets/sidebar-icons.svg'), 'utf8');

app.get('/healthz', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ status: 'ok', database: 'connected' }); }
  catch { res.status(503).json({ status: 'error', database: 'unavailable' }); }
});
app.get('/check_zip.php', (_req,res) => res.json({ runtime: 'Node.js', node: process.version, spreadsheetExport: 'enabled' }));

async function dashboardData() {
  const [tournaments] = await pool.execute(`SELECT t.*,
      (SELECT COUNT(*) FROM categories c WHERE c.tournament_id=t.tournament_id) AS category_count,
      (SELECT COUNT(*) FROM courts ct WHERE ct.tournament_id=t.tournament_id) AS number_of_courts
    FROM tournaments t ORDER BY t.created_at DESC`);
  return {
    tournaments,
    totalTournaments: tournaments.length,
    activeTournaments: tournaments.filter((t) => t.status === 'Ongoing').length,
    plannedTournaments: tournaments.filter((t) => ['Planning', 'Registration'].includes(t.status)).length,
  };
}

app.get(['/', '/index.php'], async (req, res, next) => {
  try {
    const data = await dashboardData();
    res.render('dashboard', {
      ...data, page: 'dashboard', title: 'Tournament Control Center',
      tournamentId: positiveInt(req.session.active_tournament_id),
      success: req.query.deleted ? 'Tournament and its related tournament data were deleted.' : '',
      errors: [],
    });
  } catch (error) { next(error); }
});

app.post(['/index.php', '/'], async (req, res, next) => {
  const errors = [];
  const action = String(req.body.action || '');
  try {
    if (action === 'delete_tournament') {
      const id = positiveInt(req.body.tournament_id);
      if (!id) throw new Error('Select a valid tournament to delete.');
      await transaction(async (db) => {
        const [exists] = await db.execute('SELECT tournament_id FROM tournaments WHERE tournament_id=? FOR UPDATE', [id]);
        if (!exists.length) throw new Error('Tournament was not found.');
        const [teamRows] = await db.execute(`SELECT DISTINCT te.team_id FROM tournament_entries te JOIN categories c ON c.category_id=te.category_id WHERE c.tournament_id=? AND te.team_id IS NOT NULL`, [id]);
        await db.execute('DELETE ms FROM match_scores ms JOIN matches m ON m.match_id=ms.match_id JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=?', [id]);
        await db.execute('DELETE sch FROM match_schedules sch JOIN matches m ON m.match_id=sch.match_id JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=?', [id]);
        await db.execute('DELETE m FROM matches m JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=?', [id]);
        await db.execute('DELETE st FROM standings st JOIN brackets b ON b.bracket_id=st.bracket_id JOIN categories c ON c.category_id=b.category_id WHERE c.tournament_id=?', [id]);
        await db.execute('DELETE b FROM brackets b JOIN categories c ON c.category_id=b.category_id WHERE c.tournament_id=?', [id]);
        await db.execute('DELETE te FROM tournament_entries te JOIN categories c ON c.category_id=te.category_id WHERE c.tournament_id=?', [id]);
        await db.execute('DELETE FROM categories WHERE tournament_id=?', [id]);
        await db.execute('DELETE FROM courts WHERE tournament_id=?', [id]);
        const teamIds = teamRows.map((row) => Number(row.team_id)).filter(Boolean);
        if (teamIds.length) {
          const marks = teamIds.map(() => '?').join(',');
          await db.execute(`DELETE tm FROM team_members tm WHERE tm.team_id IN (${marks}) AND NOT EXISTS (SELECT 1 FROM tournament_entries te WHERE te.team_id=tm.team_id)`, teamIds);
          await db.execute(`DELETE t FROM teams t WHERE t.team_id IN (${marks}) AND NOT EXISTS (SELECT 1 FROM tournament_entries te WHERE te.team_id=t.team_id)`, teamIds);
        }
        await db.execute('DELETE FROM tournaments WHERE tournament_id=?', [id]);
      });
      return res.redirect('/index.php?deleted=1');
    }

    if (action !== 'create_tournament') throw new Error('Unknown tournament action.');
    const name = String(req.body.tournament_name || '').trim();
    const days = Number.parseInt(req.body.number_of_days, 10);
    const courts = Number.parseInt(req.body.number_of_courts, 10);
    const startDate = String(req.body.start_date || '').trim();
    const names = Array.isArray(req.body.categories) ? req.body.categories : [req.body.categories].filter(Boolean);
    const types = Array.isArray(req.body.category_types) ? req.body.category_types : [req.body.category_types].filter(Boolean);
    const formats = Array.isArray(req.body.game_formats) ? req.body.game_formats : [req.body.game_formats].filter(Boolean);
    if (!name) errors.push('Tournament name is required.');
    if (!Number.isInteger(days) || days < 1 || days > 30) errors.push('Number of days must be between 1 and 30.');
    if (!Number.isInteger(courts) || courts < 1 || courts > 100) errors.push('Number of courts must be between 1 and 100.');
    if (startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) errors.push('Please provide a valid start date.');
    const categories = names.map((categoryName, index) => ({
      name: String(categoryName || '').trim(),
      type: ['Singles', 'Doubles'].includes(types[index]) ? types[index] : 'Doubles',
      format: ['Round Robin', 'Single Elimination', 'Round Robin + Elimination'].includes(formats[index]) ? formats[index] : 'Round Robin + Elimination',
    })).filter((category) => category.name);
    if (!categories.length) errors.push('Add at least one category.');
    if (!errors.length) {
      await transaction(async (db) => {
        let endDate = null;
        if (startDate) { const end = new Date(`${startDate}T00:00:00`); end.setDate(end.getDate() + days - 1); endDate = end.toISOString().slice(0, 10); }
        const [insert] = await db.execute('INSERT INTO tournaments (tournament_name,number_of_days,start_date,end_date,number_of_courts,status) VALUES (?,?,?,?,?,?)', [name, days, startDate || null, endDate, courts, 'Planning']);
        const id = insert.insertId;
        for (const category of categories) await db.execute('INSERT INTO categories (tournament_id,category_name,category_type,game_format) VALUES (?,?,?,?)', [id, category.name, category.type, category.format]);
        for (let court = 1; court <= courts; court++) await db.execute('INSERT INTO courts (tournament_id,court_name) VALUES (?,?)', [id, `Court ${court}`]);
        req.session.active_tournament_id = id;
      });
      return res.redirect('/index.php?created=1');
    }
    const data = await dashboardData();
    res.status(422).render('dashboard', { ...data, page: 'dashboard', title: 'Tournament Control Center', tournamentId: positiveInt(req.session.active_tournament_id), success: '', errors });
  } catch (error) { next(error); }
});

app.get('/workspace.php', async (req, res, next) => {
  try {
    const [tournaments] = await pool.execute('SELECT tournament_id,tournament_name,number_of_days,start_date,end_date,number_of_courts,status FROM tournaments ORDER BY tournament_id DESC');
    let id = positiveInt(req.query.tournament_id, positiveInt(req.session.active_tournament_id));
    if (!tournaments.some((tournament) => Number(tournament.tournament_id) === id)) id = Number(tournaments[0]?.tournament_id || 0);
    const tournament = tournaments.find((item) => Number(item.tournament_id) === id) || null;
    if (tournament) req.session.active_tournament_id = id;
    const counts = { categories: 0, entries: 0, matches: 0, scheduled: 0, completed: 0, ongoing: 0 };
    if (tournament) {
      const queries = [
        ['categories', 'SELECT COUNT(*) AS total FROM categories WHERE tournament_id=?'],
        ['entries', 'SELECT COUNT(*) AS total FROM tournament_entries te JOIN categories c ON c.category_id=te.category_id WHERE c.tournament_id=?'],
        ['matches', 'SELECT COUNT(*) AS total FROM matches m JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=?'],
        ['scheduled', 'SELECT COUNT(*) AS total FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=?'],
        ['completed', "SELECT COUNT(*) AS total FROM matches m JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=? AND m.match_status='Completed'"],
        ['ongoing', "SELECT COUNT(*) AS total FROM matches m JOIN categories c ON c.category_id=m.category_id WHERE c.tournament_id=? AND m.match_status='Ongoing'"],
      ];
      const results = await Promise.all(queries.map(([, sql]) => pool.execute(sql, [id])));
      queries.forEach(([key], index) => { counts[key] = Number(results[index][0][0].total); });
    }
    res.render('workspace', {
      page: 'workspace', title: 'Tournament Workspace', tournamentId: id,
      tournaments, tournament, counts,
      modules: [
        ['/players.php', 'Players & Teams', 'Register singles players and doubles pairs', 'players'],
        ['/brackets.php', 'Brackets', 'Generate and manage category brackets', 'brackets'],
        ['/schedule.php', 'Schedule & Courts', 'Assign match days and courts', 'courts'],
        ['/live_feed.php', 'Live Feed', 'Display current and upcoming court matches', 'live'],
        ['/scoring.php', 'Scoring & Standings', 'Record results and track standings', 'scoring'],
      ],
    });
  } catch (error) { next(error); }
});

async function renderTournamentSetup(req, res, errors = [], success = '') {
  const [tournaments] = await pool.execute(`SELECT t.*,
      (SELECT COUNT(*) FROM categories c WHERE c.tournament_id=t.tournament_id) AS category_count,
      (SELECT COUNT(*) FROM tournament_entries te JOIN categories c ON c.category_id=te.category_id WHERE c.tournament_id=t.tournament_id AND te.registration_status='Registered') AS entry_count
    FROM tournaments t ORDER BY t.created_at DESC`);
  let id = positiveInt(req.query.id, positiveInt(req.body.tournament_id, positiveInt(req.session.active_tournament_id)));
  let tournament = tournaments.find((item) => Number(item.tournament_id) === id) || null;
  if (!tournament && !id && tournaments.length) { id = Number(tournaments[0].tournament_id); tournament = tournaments[0]; }
  let categories = [];
  let courts = [];
  if (tournament) {
    req.session.active_tournament_id = id;
    [categories] = await pool.execute(`SELECT c.*,
        (SELECT COUNT(*) FROM tournament_entries te WHERE te.category_id=c.category_id AND te.registration_status='Registered') AS entry_count
      FROM categories c WHERE c.tournament_id=? ORDER BY c.category_name`, [id]);
    [courts] = await pool.execute('SELECT * FROM courts WHERE tournament_id=? ORDER BY court_id', [id]);
  }
  res.render('tournaments', { page: 'tournaments', title: 'Tournament Setup', tournamentId: id, tournaments, tournament, categories, courts, errors, success });
}

app.get('/tournaments.php', async (req, res, next) => {
  try {
    const message = req.query.saved ? 'Tournament details updated.' : req.query.category_added ? 'Category added.' : req.query.category_deleted ? 'Category deleted.' : '';
    await renderTournamentSetup(req, res, [], message);
  } catch (error) { next(error); }
});

app.post('/tournaments.php', async (req, res, next) => {
  const id = positiveInt(req.body.tournament_id, positiveInt(req.session.active_tournament_id));
  const statuses = ['Planning', 'Registration', 'Ongoing', 'Completed'];
  try {
    const action = String(req.body.action || '');
    if (action === 'update_tournament') {
      const name = String(req.body.tournament_name || '').trim();
      const days = Number.parseInt(req.body.number_of_days, 10);
      const courts = Number.parseInt(req.body.number_of_courts, 10);
      const date = String(req.body.start_date || '').trim();
      const status = String(req.body.status || 'Planning');
      if (!name) throw new Error('Tournament name is required.');
      if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('Days must be between 1 and 30.');
      if (!Number.isInteger(courts) || courts < 1 || courts > 100) throw new Error('Courts must be between 1 and 100.');
      if (!statuses.includes(status)) throw new Error('Choose a valid status.');
      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Enter a valid start date.');
      let endDate = null;
      if (date) { const end = new Date(`${date}T00:00:00`); end.setDate(end.getDate() + days - 1); endDate = end.toISOString().slice(0, 10); }
      await transaction(async (db) => {
        await db.execute('UPDATE tournaments SET tournament_name=?,number_of_days=?,start_date=?,end_date=?,number_of_courts=?,status=? WHERE tournament_id=?', [name, days, date || null, endDate, courts, status, id]);
        const [existing] = await db.execute('SELECT court_id,court_name FROM courts WHERE tournament_id=? ORDER BY court_id FOR UPDATE', [id]);
        while (existing.length < courts) {
          const courtName = `Court ${existing.length + 1}`;
          const [insert] = await db.execute('INSERT INTO courts(tournament_id,court_name,is_active) VALUES(?,?,1)', [id, courtName]);
          existing.push({ court_id: insert.insertId, court_name: courtName });
        }
        for (const court of existing.slice(courts)) {
          const [[{ total }]] = await db.execute('SELECT COUNT(*) AS total FROM match_schedules WHERE court_id=?', [court.court_id]);
          if (Number(total)) throw new Error('Cannot reduce courts while matches are assigned to the extra courts. Move those matches first.');
          await db.execute('DELETE FROM courts WHERE court_id=?', [court.court_id]);
        }
      });
      return res.redirect(`/tournaments.php?id=${id}&saved=1`);
    }
    if (action === 'add_category') {
      const name = String(req.body.category_name || '').trim();
      const type = String(req.body.category_type || 'Doubles');
      const format = String(req.body.game_format || 'Round Robin');
      if (!name) throw new Error('Category name is required.');
      if (!['Singles', 'Doubles'].includes(type)) throw new Error('Invalid category type.');
      if (!['Round Robin', 'Single Elimination', 'Round Robin + Elimination'].includes(format)) throw new Error('Invalid game format.');
      await pool.execute('INSERT INTO categories(tournament_id,category_name,category_type,game_format) VALUES(?,?,?,?)', [id, name, type, format]);
      return res.redirect(`/tournaments.php?id=${id}&category_added=1`);
    }
    if (action === 'delete_category') {
      const categoryId = positiveInt(req.body.category_id);
      const [[category]] = await pool.execute('SELECT category_id FROM categories WHERE category_id=? AND tournament_id=?', [categoryId, id]);
      if (!category) throw new Error('Category not found.');
      const [[{ total }]] = await pool.execute('SELECT COUNT(*) AS total FROM matches WHERE category_id=?', [categoryId]);
      if (Number(total)) throw new Error('This category already has matches. Remove its matches before deleting it.');
      await pool.execute('DELETE FROM categories WHERE category_id=?', [categoryId]);
      return res.redirect(`/tournaments.php?id=${id}&category_deleted=1`);
    }
    throw new Error('Unknown setup action.');
  } catch (error) {
    try { await renderTournamentSetup(req, res.status(422), [error.message], ''); }
    catch (renderError) { next(renderError); }
  }
});

app.get('/live_feed.php', async (req, res, next) => {
  try {
    const [tournaments] = await pool.execute('SELECT tournament_id,tournament_name,start_date FROM tournaments ORDER BY start_date DESC,tournament_id DESC');
    let tournamentId = positiveInt(req.query.tournament_id, positiveInt(req.session.active_tournament_id));
    if (!tournaments.some((item) => Number(item.tournament_id) === tournamentId)) tournamentId = Number(tournaments[0]?.tournament_id || 0);
    if (tournamentId) req.session.active_tournament_id = tournamentId;
    const tournament = tournaments.find((item) => Number(item.tournament_id) === tournamentId) || null;
    const [categories] = tournamentId ? await pool.execute('SELECT category_id,category_name FROM categories WHERE tournament_id=? ORDER BY category_name', [tournamentId]) : [[]];
    const categoryId = positiveInt(req.query.category_id);
    let gameDate = String(req.query.game_date || '');
    if (!gameDate && tournamentId) {
      const dateFilter = categoryId ? ' AND cat.category_id=?' : '';
      const values = categoryId ? [tournamentId, categoryId] : [tournamentId];
      const [[latest]] = await pool.execute(`SELECT MAX(ms.tournament_day) AS game_date FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id WHERE cat.tournament_id=?${dateFilter}`, values);
      gameDate = latest.game_date || new Date().toISOString().slice(0, 10);
    }
    const [courts] = tournamentId ? await pool.execute('SELECT court_id,court_name FROM courts WHERE tournament_id=? AND is_active=1 ORDER BY court_name', [tournamentId]) : [[]];
    let matches = [];
    if (tournamentId && gameDate) {
      const categoryFilter = categoryId ? ' AND cat.category_id=?' : '';
      const values = categoryId ? [tournamentId, gameDate, categoryId] : [tournamentId, gameDate];
      [matches] = await pool.execute(`SELECT ms.tournament_day,ms.schedule_order,c.court_id,c.court_name,cat.category_id,cat.category_name,
        m.match_id,m.bracket_id,b.bracket_order,m.round_name,m.match_number,m.match_status,
        e1.entry_name AS entry1_name,e2.entry_name AS entry2_name
        FROM match_schedules ms JOIN matches m ON m.match_id=ms.match_id JOIN categories cat ON cat.category_id=m.category_id
        LEFT JOIN brackets b ON b.bracket_id=m.bracket_id JOIN courts c ON c.court_id=ms.court_id
        LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id
        WHERE cat.tournament_id=? AND ms.tournament_day=?${categoryFilter} ORDER BY c.court_name,ms.schedule_order,m.match_number`, values);
    }
    const colors = ['#00f0ff','#ff2e88','#fcee0a','#7a00ff','#00f0b5','#ff6b35'];
    const groups = new Map(courts.map((court) => [Number(court.court_id), { court, matches: [] }]));
    for (const match of matches) {
      if (!groups.has(Number(match.court_id))) groups.set(Number(match.court_id), { court: { court_name: match.court_name }, matches: [] });
      groups.get(Number(match.court_id)).matches.push(match);
    }
    res.render('live-feed', { page: 'live_feed', title: 'Live Feed', tournamentId, tournament, tournaments, categories, categoryId, gameDate, courts, groups: [...groups.values()], colors });
  } catch (error) { next(error); }
});

app.get('/display_screen.php', async (req, res, next) => {
  try {
    const [tournaments] = await pool.execute('SELECT tournament_id,tournament_name FROM tournaments ORDER BY tournament_id DESC');
    const requestedId = positiveInt(req.query.tournament_id, positiveInt(req.body.tournament_id));
    const tournamentId = tournaments.some((item) => Number(item.tournament_id) === requestedId) ? requestedId : Number(tournaments[0]?.tournament_id || 0);
    const [courts] = tournamentId ? await pool.execute('SELECT court_id,court_name FROM courts WHERE tournament_id=? AND is_active=1 ORDER BY court_name', [tournamentId]) : [[]];
    const now = new Map();
    const next = new Map();
    for (const court of courts) {
      const base = `SELECT m.match_id,m.match_status,m.round_name,m.match_number,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,ms.schedule_order,cat.category_name,b.bracket_order
        FROM matches m JOIN match_schedules ms ON ms.match_id=m.match_id LEFT JOIN categories cat ON cat.category_id=m.category_id LEFT JOIN brackets b ON b.bracket_id=m.bracket_id
        LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id WHERE ms.court_id=?`;
      const [[current]] = await pool.execute(`${base} AND m.match_status='Ongoing' ORDER BY ms.schedule_order LIMIT 1`, [court.court_id]);
      const [[upcoming]] = await pool.execute(`${base} AND m.match_status IN ('Ready','Scheduled','Pending') ORDER BY ms.is_manual_override DESC,ms.schedule_order LIMIT 1`, [court.court_id]);
      now.set(Number(court.court_id), current || null);
      next.set(Number(court.court_id), upcoming || null);
    }
    res.render('display-screen', { tournaments, tournamentId, courts, now, next });
  } catch (error) { next(error); }
});

app.get('/display_standings.php', async (req, res, next) => {
  try {
    const [tournaments] = await pool.execute('SELECT tournament_id,tournament_name FROM tournaments ORDER BY tournament_id DESC');
    const tournamentId = positiveInt(req.query.tournament_id, Number(tournaments[0]?.tournament_id || 0));
    const tournament = tournaments.find((item) => Number(item.tournament_id) === tournamentId);
    const [categories] = tournament ? await pool.execute('SELECT category_id,category_name FROM categories WHERE tournament_id=? ORDER BY category_name', [tournamentId]) : [[]];
    const categoryId = positiveInt(req.query.category_id, Number(categories[0]?.category_id || 0));
    const category = categories.find((item) => Number(item.category_id) === categoryId);
    const brackets = [];
    let matchCount = 0; let completedCount = 0; let eliminationPlacements = { limit: 0, ranked: {}, podium: { 1: null, 2: null, 3: null } };
    if (category) {
      const [matches] = await pool.execute(`SELECT m.match_id,m.bracket_id,m.round_name,m.match_number,m.entry1_id,m.entry2_id,m.winner_entry_id,m.match_status,
        b.bracket_name,b.bracket_order,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,
        ms.tournament_day,ms.scheduled_start,ms.schedule_order,c.court_name
        FROM matches m LEFT JOIN brackets b ON b.bracket_id=m.bracket_id
        LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id
        LEFT JOIN match_schedules ms ON ms.match_id=m.match_id LEFT JOIN courts c ON c.court_id=ms.court_id
        WHERE m.category_id=? AND LOWER(m.round_name)='round robin'
        ORDER BY COALESCE(b.bracket_order,0),ms.tournament_day,ms.scheduled_start,ms.schedule_order,c.court_name,m.match_number`, [categoryId]);
      matchCount = matches.length;
      const sequenced = matches.filter((match) => match.tournament_day).sort((a,b) => Number(a.bracket_order||0)-Number(b.bracket_order||0) || String(a.tournament_day||'').localeCompare(String(b.tournament_day||'')) || String(a.scheduled_start||'').localeCompare(String(b.scheduled_start||'')) || Number(a.schedule_order||Number.MAX_SAFE_INTEGER)-Number(b.schedule_order||Number.MAX_SAFE_INTEGER) || String(a.court_name||'').localeCompare(String(b.court_name||'')) || Number(a.match_number)-Number(b.match_number));
      const matchOrder = new Map(); const dayCounts = new Map();
      for (const match of sequenced) { const day=String(match.tournament_day);dayCounts.set(day,(dayCounts.get(day)||0)+1);matchOrder.set(Number(match.match_id),dayCounts.get(day)); }
      const matchIds = matches.map((match) => Number(match.match_id));
      const scoresByMatch = {};
      if (matchIds.length) {
        const [scores] = await pool.query(`SELECT match_id,game_number,entry1_score,entry2_score FROM match_scores WHERE match_id IN (${matchIds.map(()=>'?').join(',')}) ORDER BY game_number`, matchIds);
        for (const score of scores) (scoresByMatch[Number(score.match_id)] ||= []).push(score);
      }
      const bracketMap = new Map(); const headToHeadByBracket = new Map();
      for (const match of matches) {
        const first=Number(match.entry1_id||0);const second=Number(match.entry2_id||0);if(!first||!second)continue;
        const scores=scoresByMatch[Number(match.match_id)]||[];const firstPoints=scores.reduce((n,row)=>n+Number(row.entry1_score),0);const secondPoints=scores.reduce((n,row)=>n+Number(row.entry2_score),0);
        let winner=Number(match.winner_entry_id||0);
        if (![first,second].includes(winner) && String(match.match_status).toLowerCase()==='completed' && firstPoints!==secondPoints) winner=firstPoints>secondPoints?first:second;
        if(!winner)continue;completedCount++;
        const bracketId=Number(match.bracket_id||0);
        if(!bracketMap.has(bracketId))bracketMap.set(bracketId,{name:match.bracket_name||'Bracket',order:Number(match.bracket_order||1),rows:{}});
        const h2h=headToHeadByBracket.get(bracketId)||{};headToHeadByBracket.set(bracketId,h2h);
        const loser=winner===first?second:first;h2h[winner] ||= {};h2h[winner][loser]=(h2h[winner][loser]||0)+1;
        const bracket=bracketMap.get(bracketId);
        for(const entryId of [first,second]) if(!bracket.rows[entryId]) bracket.rows[entryId]={name:entryId===first?match.entry1_name:match.entry2_name,played:0,wins:0,losses:0,scored:0,conceded:0,match_orders:[]};
        const orderNo=matchOrder.get(Number(match.match_id)); if(orderNo){for(const entryId of [first,second])bracket.rows[entryId].match_orders.push(orderNo);}
        for(const [entryId,scored,conceded] of [[first,firstPoints,secondPoints],[second,secondPoints,firstPoints]]){const row=bracket.rows[entryId];row.played++;row.scored+=scored;row.conceded+=conceded;if(entryId===winner)row.wins++;else row.losses++;}
      }
      for(const [bracketId,bracket] of bracketMap)brackets.push({...bracket,rows:rankRoundRobinRows(bracket.rows,headToHeadByBracket.get(bracketId)||[])});
      brackets.sort((a,b)=>a.order-b.order);
      const [eliminationMatches] = await pool.execute(`SELECT m.match_id,m.round_name,m.entry1_id,m.entry2_id,m.winner_entry_id,m.match_status,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name
        FROM matches m LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id
        WHERE m.category_id=? AND LOWER(m.round_name)<>'round robin' ORDER BY m.match_number`, [categoryId]);
      const eliminationIds=eliminationMatches.map((match)=>Number(match.match_id));const eliminationScores={};
      if(eliminationIds.length){const [scores]=await pool.query(`SELECT match_id,game_number,entry1_score,entry2_score FROM match_scores WHERE match_id IN (${eliminationIds.map(()=>'?').join(',')}) ORDER BY game_number`,eliminationIds);for(const score of scores)(eliminationScores[Number(score.match_id)] ||= []).push(score);}
      eliminationPlacements=buildEliminationPlacements(eliminationMatches,eliminationScores);
    }
    res.render('display-standings',{tournaments,tournamentId,tournamentName:tournament?.tournament_name||'Tournament',categories,categoryId,categoryName:category?.category_name||'',brackets,matchCount,completedCount,eliminationPlacements});
  } catch(error) { next(error); }
});

app.get('/print_score_sheets.php', async (req, res, next) => {
  try {
    const tournamentId = positiveInt(req.query.tournament_id);
    const categoryId = positiveInt(req.query.category_id);
    const gameDate = String(req.query.game_date || new Date().toISOString().slice(0, 10));
    const includeScheduled = Number(req.query.scheduled ?? 1) === 1;
    const startRound = ['round_of_16','quarterfinals','semifinals'].includes(String(req.query.elimination_start_round || '')) ? String(req.query.elimination_start_round) : '';
    if (!tournamentId) return res.status(400).send('Choose a tournament from the Live Feed page.');
    const params = [tournamentId]; const categoryClause = categoryId ? ' AND cat.category_id=?' : '';
    if (categoryId) params.push(categoryId);
    const base = `SELECT m.match_id,m.category_id,m.bracket_id,m.round_name,m.match_number,cat.category_name,b.bracket_name,b.bracket_order,
      e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,ms.tournament_day,ms.scheduled_start,ms.court_id,c.court_name,ms.schedule_order
      FROM matches m JOIN categories cat ON cat.category_id=m.category_id LEFT JOIN brackets b ON b.bracket_id=m.bracket_id
      LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id
      LEFT JOIN match_schedules ms ON ms.match_id=m.match_id LEFT JOIN courts c ON c.court_id=ms.court_id WHERE cat.tournament_id=?${categoryClause}`;
    const byId = new Map();
    if (includeScheduled) {
      const [scheduled] = await pool.execute(`${base} AND ms.match_id IS NOT NULL AND ms.tournament_day=? ORDER BY ms.schedule_order,c.court_name,m.match_number`, [...params, gameDate]);
      for (const match of scheduled) byId.set(Number(match.match_id), { ...match, blank_names: false });
    }
    const startSizes = { round_of_16: 16, quarterfinals: 8, semifinals: 4 };
    if (startRound) {
      const [elimination] = await pool.execute(`${base} AND LOWER(m.round_name) NOT IN ('round robin','group stage') ORDER BY cat.category_name,b.bracket_order,m.match_number`, params);
      const eligibleByCategory = new Map(); const startSize = startSizes[startRound];
      for (const match of elimination) {
        const round=String(match.round_name||'').trim().toLowerCase();let size=0;
        const sizeMatch=round.match(/round of\s+(\d+)/i);
        if(round==='bronze match')size=2;
        else if(sizeMatch)size=Number(sizeMatch[1]);
        else size=({quarterfinals:8,semifinals:4,final:2,finals:2})[round]||0;
        if(size&&size<=startSize){const key=Number(match.category_id);if(!eligibleByCategory.has(key))eligibleByCategory.set(key,[]);eligibleByCategory.get(key).push(match);}
      }
      const [categories] = await pool.execute(`SELECT category_id,category_name FROM categories WHERE tournament_id=?${categoryId?' AND category_id=?':''} ORDER BY category_name`, categoryId?[tournamentId,categoryId]:[tournamentId]);
      const templateRounds=({
        round_of_16:[['Round of 16',8],['Quarterfinals',4],['Semifinals',2],['Final',1],['Bronze Match',1]],
        quarterfinals:[['Quarterfinals',4],['Semifinals',2],['Final',1],['Bronze Match',1]],
        semifinals:[['Semifinals',2],['Final',1],['Bronze Match',1]],
      })[startRound];
      let virtualId=-1;
      for(const category of categories){
        const existing=eligibleByCategory.get(Number(category.category_id))||[];
        if(existing.length){for(const match of existing)byId.set(Number(match.match_id),{...match,blank_names:false});continue;}
        let order=1;
        for(const [roundName,count] of templateRounds)for(let i=0;i<count;i++)byId.set(virtualId,{match_id:virtualId--,category_id:Number(category.category_id),round_name:roundName,match_number:order++,category_name:category.category_name,bracket_name:'Elimination',bracket_order:1,entry1_name:null,entry2_name:null,tournament_day:null,scheduled_start:null,court_name:null,schedule_order:null,blank_names:true});
      }
    }
    const rows=[...byId.values()];
    const stageRank=(match)=>['round robin','group stage'].includes(String(match.round_name||'').trim().toLowerCase())?0:1;
    rows.sort((a,b)=>stageRank(a)-stageRank(b)||String(a.category_name||'').localeCompare(String(b.category_name||''))||Number(a.bracket_order||0)-Number(b.bracket_order||0)||String(a.tournament_day||'').localeCompare(String(b.tournament_day||''))||String(a.scheduled_start||'').localeCompare(String(b.scheduled_start||''))||Number(a.schedule_order??Number.MAX_SAFE_INTEGER)-Number(b.schedule_order??Number.MAX_SAFE_INTEGER)||String(a.court_name||'').localeCompare(String(b.court_name||''))||Number(a.match_number||0)-Number(b.match_number||0));
    const [tournamentRows] = await pool.execute('SELECT tournament_name FROM tournaments WHERE tournament_id=?',[tournamentId]);
    const sheetRows=rows.map((match,index)=>({match,orderNumber:index+1,blankNames:Boolean(match.blank_names)}));
    res.render('print-score-sheets',{tournamentName:tournamentRows[0]?.tournament_name||'Tournament',tournamentId,categoryId,gameDate,startRound,sheetRows});
  } catch(error) { next(error); }
});

async function renderBrackets(req,res,errors=[],success=''){
  const [tournaments]=await pool.execute('SELECT tournament_id,tournament_name FROM tournaments ORDER BY created_at DESC');
  let tournamentId=positiveInt(req.query.tournament_id,positiveInt(req.body.tournament_id,positiveInt(req.session.active_tournament_id)));
  if(!tournaments.some(item=>Number(item.tournament_id)===tournamentId))tournamentId=Number(tournaments[0]?.tournament_id||0);
  const tournament=tournaments.find(item=>Number(item.tournament_id)===tournamentId)||null;
  if(tournament)req.session.active_tournament_id=tournamentId;
  const [categories]=tournament?await pool.execute('SELECT category_id,category_name,category_type,game_format,teams_per_bracket,qualifying_teams FROM categories WHERE tournament_id=? ORDER BY category_name',[tournamentId]):[[]];
  const categoryId=positiveInt(req.query.category_id,positiveInt(req.body.category_id));
  const category=categories.find(item=>Number(item.category_id)===categoryId)||null;
  const [[registeredResult]]=category?await pool.execute("SELECT COUNT(*) AS total FROM tournament_entries WHERE category_id=? AND registration_status='Registered'",[categoryId]):[[{total:0}]];
  const [matches]=category?await pool.execute('SELECT m.*,b.bracket_name,b.bracket_order FROM matches m LEFT JOIN brackets b ON b.bracket_id=m.bracket_id WHERE m.category_id=? ORDER BY m.match_number',[categoryId]):[[]];
  const entryIds=[...new Set(matches.flatMap(m=>[m.entry1_id,m.entry2_id,m.winner_entry_id].map(Number).filter(Boolean)))];
  const entryNames={};
  if(entryIds.length){const [entries]=await pool.query(`SELECT entry_id,entry_name FROM tournament_entries WHERE entry_id IN (${entryIds.map(()=>'?').join(',')})`,entryIds);for(const item of entries)entryNames[Number(item.entry_id)]=item.entry_name;}
  const groupMatches=matches.filter(match=>String(match.round_name||'').trim().toLowerCase()==='round robin');
  const groups=new Map();
  for(const match of groupMatches){const key=Number(match.bracket_id||0);if(!groups.has(key))groups.set(key,{name:match.bracket_name||'Group',order:Number(match.bracket_order||1),entries:new Set(),matches:0});const group=groups.get(key);group.matches++;for(const id of [match.entry1_id,match.entry2_id].map(Number).filter(Boolean))group.entries.add(id);}
  const groupSummaries=[...groups.values()].map(group=>({...group,entries:[...group.entries].map(id=>entryNames[id]||'Entry')}));
  return res.render('brackets',{page:'brackets',title:'Brackets',tournamentId,tournament,tournaments,categories,category,categoryId,registeredCount:Number(registeredResult.total),matches,entryNames,groupSummaries,eliminationMatchCount:matches.length-groupMatches.length,errors,success});
}

app.get('/brackets.php',async(req,res,next)=>{
  try{const success=req.query.generated?'Matches generated successfully.':req.query.cleared?'Existing bracket cleared. You can now generate it again.':'';await renderBrackets(req,res,[],success);}catch(error){next(error);}
});

app.post('/brackets.php',async(req,res,next)=>{
  const tournamentId=positiveInt(req.body.tournament_id);const categoryId=positiveInt(req.body.category_id);const action=String(req.body.action||'');
  try{
    if(action==='generate'){
      const [[category]]=await pool.execute('SELECT category_id,game_format FROM categories WHERE category_id=? AND tournament_id=?',[categoryId,tournamentId]);
      if(!category)throw new Error('Select a valid category.');
      const [entries]=await pool.execute("SELECT entry_id,entry_name FROM tournament_entries WHERE category_id=? AND registration_status='Registered' ORDER BY entry_id",[categoryId]);
      if(entries.length<2)throw new Error('At least 2 registered entries are required.');
      const [[{total}]]=await pool.execute('SELECT COUNT(*) AS total FROM matches WHERE category_id=?',[categoryId]);
      if(Number(total)>0)throw new Error('Matches already exist for this category. Use Regenerate only if no scores or match progress have been recorded.');
      const bracketCount=Number.parseInt(req.body.bracket_count,10)||1;
      if(bracketCount<1||bracketCount>entries.length)throw new Error('Bracket count must be between 1 and the number of registered entries.');
      if(category.game_format==='Single Elimination'&&bracketCount>1)throw new Error('Single Elimination currently uses one bracket. Choose Round Robin or Hybrid to divide entries into multiple groups.');
      for(let i=entries.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[entries[i],entries[j]]=[entries[j],entries[i]];}
      const groups=Array.from({length:bracketCount},()=>[]);entries.forEach((entry,index)=>groups[index%bracketCount].push(entry));
      await transaction(async(db)=>{
        let matchNumber=0;
        if(['Round Robin','Round Robin + Elimination'].includes(category.game_format)){
          for(let groupIndex=0;groupIndex<groups.length;groupIndex++){
            const group=groups[groupIndex];const name=`${category.game_format==='Round Robin'?'Bracket ':'Group '}${String.fromCharCode(65+groupIndex)}`;
            const [insert]=await db.execute('INSERT INTO brackets(category_id,bracket_name,bracket_order) VALUES(?,?,?)',[categoryId,name,groupIndex+1]);const bracketId=insert.insertId;
            for(let i=0;i<group.length;i++)for(let j=i+1;j<group.length;j++){matchNumber++;await db.execute("INSERT INTO matches(category_id,bracket_id,round_name,match_number,entry1_id,entry2_id,match_status) VALUES(?,?,'Round Robin',?,?,?,'Pending')",[categoryId,bracketId,matchNumber,group[i].entry_id,group[j].entry_id]);}
          }
        }else{
          let size=1;while(size<entries.length)size*=2;const rounds=Math.log2(size);const bracketIds=[];const matchIdsByRound=[];
          for(let round=1;round<=rounds;round++){const name=round===rounds?'Final':round===1?`Round of ${size}`:`Round ${round}`;const [insert]=await db.execute('INSERT INTO brackets(category_id,bracket_name,bracket_order) VALUES(?,?,?)',[categoryId,name,round]);bracketIds.push(insert.insertId);}
          for(let round=1;round<=rounds;round++){
            const count=size/(2**round);const roundIds=[];
            for(let matchNo=1;matchNo<=count;matchNo++){
              matchNumber++;const roundName=round===rounds?'Final':round===rounds-1?'Semifinal':round===1?`Round of ${size}`:`Round ${round}`;
              const first=round===1?entries[(matchNo-1)*2]?.entry_id||null:null;const second=round===1?entries[(matchNo-1)*2+1]?.entry_id||null:null;
              const [insert]=await db.execute("INSERT INTO matches(category_id,bracket_id,round_name,match_number,entry1_id,entry2_id,match_status) VALUES(?,?,?,?,?,?, 'Pending')",[categoryId,bracketIds[round-1],roundName,matchNumber,first,second]);roundIds.push(insert.insertId);
            }
            matchIdsByRound.push(roundIds);
          }
          for(let round=0;round<matchIdsByRound.length-1;round++)for(let index=0;index<matchIdsByRound[round].length;index++)await db.execute('UPDATE matches SET next_match_id=?,winner_slot=? WHERE match_id=?',[matchIdsByRound[round+1][Math.floor(index/2)],index%2===0?'Entry1':'Entry2',matchIdsByRound[round][index]]);
        }
      });
      return res.redirect(`/brackets.php?tournament_id=${tournamentId}&category_id=${categoryId}&generated=1`);
    }
    if(action==='regenerate'){
      const [[{total:scores}]]=await pool.execute('SELECT COUNT(*) AS total FROM match_scores ms JOIN matches m ON m.match_id=ms.match_id WHERE m.category_id=?',[categoryId]);
      if(Number(scores)>0)throw new Error('Cannot regenerate: scores already exist.');
      const [[{total:progress}]]=await pool.execute("SELECT COUNT(*) AS total FROM matches WHERE category_id=? AND match_status NOT IN ('Pending')",[categoryId]);
      if(Number(progress)>0)throw new Error('Cannot regenerate: some matches have progressed beyond Pending.');
      await transaction(async(db)=>{await db.execute('DELETE FROM matches WHERE category_id=?',[categoryId]);await db.execute('DELETE FROM brackets WHERE category_id=?',[categoryId]);});
      return res.redirect(`/brackets.php?tournament_id=${tournamentId}&category_id=${categoryId}&cleared=1`);
    }
    throw new Error('Unknown bracket action.');
  }catch(error){try{await renderBrackets(req,res.status(422),[error.message],'');}catch(renderError){next(renderError);}}
});

async function playersPageData(req){
  const [tournaments]=await pool.execute('SELECT tournament_id,tournament_name FROM tournaments ORDER BY created_at DESC');
  let tournamentId=positiveInt(req.query.tournament_id,positiveInt(req.body.tournament_id,positiveInt(req.session.active_tournament_id)));
  if(!tournaments.some(item=>Number(item.tournament_id)===tournamentId))tournamentId=Number(tournaments[0]?.tournament_id||0);
  if(tournamentId)req.session.active_tournament_id=tournamentId;
  const tournament=tournaments.find(item=>Number(item.tournament_id)===tournamentId)||null;
  const [categories]=tournament?await pool.execute('SELECT category_id,category_name,category_type FROM categories WHERE tournament_id=? ORDER BY category_name',[tournamentId]):[[]];
  const categoryId=positiveInt(req.query.category_id,positiveInt(req.body.category_id));
  const category=categories.find(item=>Number(item.category_id)===categoryId)||null;
  const [entries]=category?await pool.execute("SELECT entry_id,entry_name,entry_type,registered_at FROM tournament_entries WHERE category_id=? AND registration_status='Registered' ORDER BY registered_at DESC",[categoryId]):[[]];
  return {tournaments,tournamentId,tournament,categories,categoryId,category,entries,teamCount:entries.filter(row=>row.entry_type==='Team').length,playerCount:entries.filter(row=>row.entry_type!=='Team').length};
}

async function renderPlayers(req,res,errors=[],success=''){
  const data=await playersPageData(req);
  return res.render('players',{page:'players',title:'Players & Teams',...data,selectedTournament:data.tournamentId,selectedCategory:data.categoryId,errors,success});
}

app.get('/players.php',async(req,res,next)=>{
  try{const success=req.query.success?'Registration added successfully.':req.query.imported?`${positiveInt(req.query.imported)} entries imported successfully.`:req.query.deleted?`${positiveInt(req.query.deleted)} registration entr${Number(req.query.deleted)===1?'y':'ies'} deleted. Player records were retained.`:'';await renderPlayers(req,res,[],success);}catch(error){next(error);}
});

async function findOrCreatePlayer(db,first,last,gender=null,contact=null){
  const [[player]]=await db.execute('SELECT player_id FROM players WHERE LOWER(first_name)=LOWER(?) AND LOWER(last_name)=LOWER(?) LIMIT 1',[first,last]);
  if(player)return Number(player.player_id);
  const [insert]=await db.execute('INSERT INTO players(first_name,last_name,gender,contact_number) VALUES(?,?,?,?)',[first,last,gender||null,contact||null]);
  return Number(insert.insertId);
}

async function registerPlayerEntry(db,categoryId,categoryType,body){
  if(categoryType==='Doubles'){
    const p1First=String(body.p1_first||'').trim();const p1Last=String(body.p1_last||'').trim();const p2First=String(body.p2_first||'').trim();const p2Last=String(body.p2_last||'').trim();
    if(!p1First||!p1Last||!p2First||!p2Last)throw new Error('Enter the full names of both players.');
    if(`${p1First} ${p1Last}`.toLowerCase()===`${p2First} ${p2Last}`.toLowerCase())throw new Error('A doubles team must contain two different players.');
    const player1=await findOrCreatePlayer(db,p1First,p1Last,body.p1_gender);const player2=await findOrCreatePlayer(db,p2First,p2Last,body.p2_gender);
    const [[{total}]]=await db.execute("SELECT COUNT(*) AS total FROM tournament_entries te JOIN team_members tm ON tm.team_id=te.team_id WHERE te.category_id=? AND tm.player_id IN (?,?) AND te.registration_status='Registered'",[categoryId,player1,player2]);
    if(Number(total))throw new Error('One or both players are already registered in this category.');
    const teamName=`${p1First} ${p1Last} / ${p2First} ${p2Last}`;const [team]=await db.execute('INSERT INTO teams(team_name) VALUES(?)',[teamName]);
    await db.execute('INSERT INTO team_members(team_id,player_id) VALUES(?,?),(?,?)',[team.insertId,player1,team.insertId,player2]);
    await db.execute('INSERT INTO tournament_entries(category_id,entry_type,team_id,entry_name) VALUES(?,?,?,?)',[categoryId,'Team',team.insertId,teamName]);
    return;
  }
  const first=String(body.first_name||'').trim();const last=String(body.last_name||'').trim();
  if(!first||!last)throw new Error('Player first and last name are required.');
  const playerId=await findOrCreatePlayer(db,first,last,body.gender,body.contact_number);
  const [[{total}]]=await db.execute("SELECT COUNT(*) AS total FROM tournament_entries WHERE category_id=? AND player_id=? AND registration_status='Registered'",[categoryId,playerId]);
  if(Number(total))throw new Error('This player is already registered in the selected category.');
  await db.execute('INSERT INTO tournament_entries(category_id,entry_type,player_id,entry_name) VALUES(?,?,?,?)',[categoryId,'Player',playerId,`${first} ${last}`]);
}

app.post('/players.php',uploadWorkbook.single('excel_file'),async(req,res,next)=>{
  const action=String(req.body.action||'');const categoryId=positiveInt(req.body.category_id);const tournamentId=positiveInt(req.body.tournament_id);req.query.tournament_id=String(tournamentId);req.query.category_id=String(categoryId);
  try{
    const [[category]]=await pool.execute('SELECT category_id,category_type FROM categories WHERE category_id=? AND tournament_id=?',[categoryId,tournamentId]);
    if(!category)throw new Error('Select a valid category.');
    if(action==='register_entry'){
      await transaction(db=>registerPlayerEntry(db,categoryId,category.category_type,req.body));
      return res.redirect(`/players.php?tournament_id=${tournamentId}&category_id=${categoryId}&success=1`);
    }
    if(action==='import_entries'){
      if(!req.file)throw new Error('Choose a valid .xlsx Excel workbook to upload.');
      const workbook=new ExcelJS.Workbook();await workbook.xlsx.load(req.file.buffer);const sheet=workbook.worksheets[0];
      if(!sheet||sheet.rowCount<2)throw new Error('The workbook has no participant rows.');
      const headers=sheet.getRow(1).values.slice(1).map(value=>String(value??'').trim().toLowerCase());
      const expected=category.category_type==='Doubles'?['player 1 first name','player 1 last name','player 1 gender','player 2 first name','player 2 last name','player 2 gender']:['first name','last name','gender','contact number'];
      if(JSON.stringify(headers)!==JSON.stringify(expected))throw new Error('The Excel columns do not match this category template. Download the correct template without changing its header row.');
      if(sheet.rowCount-1>500)throw new Error('A maximum of 500 entries can be imported at once.');
      const rows=[];for(let number=2;number<=sheet.rowCount;number++){const row=sheet.getRow(number);const values=expected.map((_,index)=>String(row.getCell(index+1).text||'').trim());if(values.some(Boolean))rows.push({number,values});}
      let imported=0;
      await transaction(async db=>{
        for(const {number,values} of rows){
          if(category.category_type==='Doubles'){
            const [p1First,p1Last,p1Gender,p2First,p2Last,p2Gender]=values;
            if(!p1First||!p1Last||!p2First||!p2Last)throw new Error(`Row ${number}: both players need first and last names.`);
            if(`${p1First} ${p1Last}`.toLowerCase()===`${p2First} ${p2Last}`.toLowerCase())throw new Error(`Row ${number}: a pair must contain two different players.`);
            await registerPlayerEntry(db,categoryId,'Doubles',{p1_first:p1First,p1_last:p1Last,p1_gender:p1Gender,p2_first:p2First,p2_last:p2Last,p2_gender:p2Gender});
          }else{
            const [first,last,gender,contact_number]=values;
            if(!first||!last)throw new Error(`Row ${number}: first and last name are required.`);
            await registerPlayerEntry(db,categoryId,'Singles',{first_name:first,last_name:last,gender,contact_number});
          }
          imported++;
        }
        if(!imported)throw new Error('No valid participant rows were found in the workbook.');
      });
      return res.redirect(`/players.php?tournament_id=${tournamentId}&category_id=${categoryId}&imported=${imported}`);
    }
    if(action==='delete_entries'||action==='delete_entry'){
      const ids=action==='delete_entry'?[positiveInt(req.body.entry_id)]:[...new Set((Array.isArray(req.body.entry_ids)?req.body.entry_ids:[req.body.entry_ids]).map(Number).filter(value=>Number.isInteger(value)&&value>0))];
      if(!ids.length||!ids[0])throw new Error(action==='delete_entry'?'Choose a valid registration entry.':'Select at least one registrant to delete.');
      let deleted=0;
      await transaction(async db=>{
        for(const id of ids){
          const [[entry]]=await db.execute('SELECT entry_id,entry_type,team_id FROM tournament_entries WHERE entry_id=? AND category_id=? FOR UPDATE',[id,categoryId]);if(!entry)continue;
          const [[{total:matchCount}]]=await db.execute('SELECT COUNT(*) AS total FROM matches WHERE entry1_id=? OR entry2_id=?',[id,id]);
          if(Number(matchCount))throw new Error('One or more selected entries are already in generated matches. Remove or regenerate the bracket before deleting them.');
          await db.execute('DELETE FROM tournament_entries WHERE entry_id=?',[id]);deleted++;
          if(entry.entry_type==='Team'&&entry.team_id){const [[{total:teamUse}]]=await db.execute('SELECT COUNT(*) AS total FROM tournament_entries WHERE team_id=?',[entry.team_id]);if(!Number(teamUse)){await db.execute('DELETE FROM team_members WHERE team_id=?',[entry.team_id]);await db.execute('DELETE FROM teams WHERE team_id=?',[entry.team_id]);}}
        }
      });
      return res.redirect(`/players.php?tournament_id=${tournamentId}&category_id=${categoryId}&deleted=${deleted}`);
    }
    throw new Error('Unknown registration action.');
  }catch(error){
    if(error instanceof multer.MulterError)error=new Error(error.code==='LIMIT_FILE_SIZE'?'File is too large. Maximum size is 5 MB.':error.message);
    try{await renderPlayers(req,res.status(422),[error.message],'');}catch(renderError){next(renderError);}
  }
});

app.get('/download_template.php',async(req,res,next)=>{
  try{
    const categoryId=positiveInt(req.query.category_id);if(!categoryId)return res.status(400).send('Select a category first.');
    const [[category]]=await pool.execute('SELECT category_name,category_type FROM categories WHERE category_id=?',[categoryId]);if(!category)return res.status(404).send('Category not found.');
    const headers=category.category_type==='Doubles'?['Player 1 First Name','Player 1 Last Name','Player 1 Gender','Player 2 First Name','Player 2 Last Name','Player 2 Gender']:['First Name','Last Name','Gender','Contact Number'];
    const workbook=new ExcelJS.Workbook();const sheet=workbook.addWorksheet('Registration');sheet.addRow(headers);sheet.getRow(1).font={bold:true};sheet.views=[{state:'frozen',ySplit:1}];sheet.columns=headers.map(header=>({header,key:header,width:Math.max(18,header.length+3)}));sheet.addRow([]);
    const filename=`registration_template_${String(category.category_name).replace(/[^A-Za-z0-9_-]+/g,'_')}.xlsx`;
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.set('Content-Disposition',`attachment; filename="${filename}"`);res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
  }catch(error){next(error);}
});

app.get('/export_brackets.php',async(req,res,next)=>{
  try{
    const tournamentId=positiveInt(req.query.tournament_id,positiveInt(req.session.active_tournament_id));const categoryId=positiveInt(req.query.category_id);
    const [[category]]=await pool.execute('SELECT c.category_id,c.category_name,c.game_format,t.tournament_name FROM categories c JOIN tournaments t ON t.tournament_id=c.tournament_id WHERE c.category_id=? AND c.tournament_id=?',[categoryId,tournamentId]);
    if(!category)return res.status(404).send('Category not found in the selected tournament.');
    const [matches]=await pool.execute(`SELECT m.match_id,m.bracket_id,m.round_name,m.match_number,m.winner_entry_id,m.match_status,b.bracket_name,b.bracket_order,e1.entry_name AS entry1_name,e2.entry_name AS entry2_name,w.entry_name AS winner_name,
      COALESCE(sc.entry1_total,0) AS entry1_score,COALESCE(sc.entry2_total,0) AS entry2_score FROM matches m LEFT JOIN brackets b ON b.bracket_id=m.bracket_id
      LEFT JOIN tournament_entries e1 ON e1.entry_id=m.entry1_id LEFT JOIN tournament_entries e2 ON e2.entry_id=m.entry2_id LEFT JOIN tournament_entries w ON w.entry_id=m.winner_entry_id
      LEFT JOIN (SELECT match_id,SUM(entry1_score) AS entry1_total,SUM(entry2_score) AS entry2_total FROM match_scores GROUP BY match_id) sc ON sc.match_id=m.match_id
      WHERE m.category_id=? ORDER BY COALESCE(b.bracket_order,999999),m.match_number,m.match_id`,[categoryId]);
    const groups=new Map();const rr=[];const elim=[];
    for(const match of matches){if(String(match.round_name).trim().toLowerCase()==='round robin'){rr.push(match);const id=Number(match.bracket_id||0);if(!groups.has(id))groups.set(id,{name:match.bracket_name||'Unassigned group',entries:new Set()});for(const name of [match.entry1_name,match.entry2_name])if(String(name||'').trim())groups.get(id).entries.add(String(name));}else elim.push(match);}
    const workbook=new ExcelJS.Workbook();workbook.creator='COURTCTRL';workbook.title=`Tournament Brackets - ${category.category_name}`;
    const makeSheet=(title,headers,rows,emptyMessage)=>{const sheet=workbook.addWorksheet(title);sheet.addRow(headers);sheet.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};sheet.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF17366D'}};sheet.views=[{state:'frozen',ySplit:1}];for(const row of rows)sheet.addRow(row);if(!rows.length)sheet.addRow([emptyMessage]);for(const column of sheet.columns)column.width=Math.min(48,Math.max(14,...sheet.getColumn(column.number).values.slice(1).map(value=>String(value??'').length+2)));return sheet;};
    makeSheet('Group Brackets',['Group / Bracket','Entry'],[...groups.values()].flatMap(group=>[...group.entries].sort((a,b)=>a.localeCompare(b,undefined,{sensitivity:'base'})).map(name=>[group.name,name])),'No Round Robin groups generated.');
    makeSheet('Round Robin Matches',['Group / Bracket','Team / Entry 1','Team / Entry 2','Score 1','Score 2','Winner','Status'],rr.map(match=>[match.bracket_name||'Unassigned group',match.entry1_name||'TBD',match.entry2_name||'TBD',match.entry1_score,match.entry2_score,match.winner_name||'',match.match_status]),'No Round Robin matches generated.');
    makeSheet('Elimination Bracket',['Round','Team / Entry 1','Team / Entry 2','Score 1','Score 2','Winner','Status'],elim.map(match=>[match.round_name,match.entry1_name||'TBD',match.entry2_name||'TBD',match.entry1_score,match.entry2_score,match.winner_name||'',match.match_status]),'No elimination matches generated yet.');
    for(const sheet of workbook.worksheets){sheet.headerFooter.oddHeader='&BCOURTCTRL';sheet.headerFooter.oddFooter=`&L${category.tournament_name} · ${category.category_name}&RPage &P of &N`;}
    const filename=`COURTCTRL_Brackets_${String(category.category_name).replace(/[^A-Za-z0-9_-]+/g,'_')}_${new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14)}.xlsx`;
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.set('Content-Disposition',`attachment; filename="${filename}"`);res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
  }catch(error){next(error);}
});

registerScoringRoutes(app,{pool,transaction});
registerScheduleRoutes(app,{pool,transaction});
registerScheduleExportRoutes(app,{pool});
registerFixedScheduleRoutes(app,{pool,transaction});
registerImportRoutes(app,{pool,transaction});

app.use((req, res) => res.status(404).send('Page not found'));
app.use((error, _req, res, _next) => {
  console.error(error);
  const status = error instanceof multer.MulterError || error.code?.startsWith('LIMIT_') || error.message?.toLowerCase().includes('.xlsx') ? 400 : 500;
  res.status(status).send(status===400?error.message:'The request could not be completed. Check the Node.js server log for details.');
});

const port = Number(process.env.PORT || 3000);
async function ensureRuntimeSchema(){
  await pool.execute(`CREATE TABLE IF NOT EXISTS category_scoring_settings (
    category_id INT NOT NULL PRIMARY KEY,games_per_match TINYINT NOT NULL DEFAULT 1,
    points_to_win TINYINT NOT NULL DEFAULT 11,win_by_two TINYINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.execute(`CREATE TABLE IF NOT EXISTS category_round_scoring_settings (
    setting_id INT AUTO_INCREMENT PRIMARY KEY,category_id INT NOT NULL,round_name VARCHAR(80) NOT NULL,
    games_per_match TINYINT NOT NULL DEFAULT 1,points_to_win TINYINT NOT NULL DEFAULT 11,win_by_two TINYINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_category_round (category_id,round_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  for(const [column,definition] of [['loser_next_match_id','INT NULL'],['loser_slot','VARCHAR(10) NULL']]){
    const [[found]]=await pool.execute("SELECT COUNT(*) AS total FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='matches' AND COLUMN_NAME=?",[column]);
    if(!Number(found.total))await pool.execute(`ALTER TABLE matches ADD COLUMN ${column} ${definition}`);
  }
}
let server;
ensureRuntimeSchema().then(()=>{server=app.listen(port,()=>console.log(`COURTCTRL Node server listening at http://localhost:${port}`));}).catch(error=>{console.error('Node database initialization failed:',error.message);process.exitCode=1;});
async function shutdown() { if(server) await new Promise((resolve)=>server.close(resolve)); await pool.end(); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
