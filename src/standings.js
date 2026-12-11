function pointsTiebreak(a, b) {
  return (b.scored - b.conceded) - (a.scored - a.conceded) || b.scored - a.scored;
}

function rankRoundRobinRows(rows, headToHead) {
  const winsGroups = new Map();
  for (const [entryId, row] of Object.entries(rows)) {
    const wins = Number(row.wins);
    if (!winsGroups.has(wins)) winsGroups.set(wins, []);
    winsGroups.get(wins).push([entryId, row]);
  }
  const ranked = [];
  for (const wins of [...winsGroups.keys()].sort((a, b) => b - a)) {
    let group = winsGroups.get(wins);
    if (group.length === 2) {
      const [[idA, rowA], [idB, rowB]] = group;
      const h2hA = Number(headToHead[idA]?.[idB] || 0);
      const h2hB = Number(headToHead[idB]?.[idA] || 0);
      if (h2hA !== h2hB) group = h2hA > h2hB ? [[idA, rowA], [idB, rowB]] : [[idB, rowB], [idA, rowA]];
      else group = group.sort((a, b) => pointsTiebreak(a[1], b[1]));
    } else if (group.length > 2) group = group.sort((a, b) => pointsTiebreak(a[1], b[1]));
    for (const [entryId, row] of group) ranked.push({ entry_id: Number(entryId), ...row });
  }
  return ranked;
}

function buildEliminationPlacements(matches, scoresByMatch) {
  const byRound = new Map();
  for (const match of matches) {
    const round = String(match.round_name || '').trim().toLowerCase();
    if (round !== 'round robin') {
      if (!byRound.has(round)) byRound.set(round, []);
      byRound.get(round).push(match);
    }
  }
  const limit = byRound.has('round of 16') ? 16 : byRound.has('quarterfinals') ? 8 : byRound.has('semifinals') ? 4 : 0;
  const ranked = {};
  const podium = { 1: null, 2: null, 3: null };
  let fourth = null;
  const entrant = (match, id) => ({ id, name: Number(id) === Number(match.entry1_id) ? match.entry1_name || 'Unknown' : match.entry2_name || 'Unknown' });
  for (const match of byRound.get('final') || byRound.get('finals') || []) {
    const winner = Number(match.winner_entry_id || 0);
    if (!winner) continue;
    const loser = winner === Number(match.entry1_id) ? Number(match.entry2_id) : Number(match.entry1_id);
    podium[1] = entrant(match, winner); podium[2] = entrant(match, loser); break;
  }
  for (const match of byRound.get('bronze match') || []) {
    const winner = Number(match.winner_entry_id || 0);
    if (!winner) continue;
    const loser = winner === Number(match.entry1_id) ? Number(match.entry2_id) : Number(match.entry1_id);
    podium[3] = entrant(match, winner); fourth = entrant(match, loser); break;
  }
  for (const rank of [1, 2, 3]) if (podium[rank]) ranked[rank] = podium[rank];
  if (fourth) ranked[4] = fourth;
  const losersFor = (roundName) => {
    const matchesInRound = byRound.get(roundName.toLowerCase()) || [];
    let complete = matchesInRound.length > 0;
    const losers = [];
    for (const match of matchesInRound) {
      const winner = Number(match.winner_entry_id || 0);
      const first = Number(match.entry1_id || 0); const second = Number(match.entry2_id || 0);
      if (!winner || !first || !second) { complete = false; continue; }
      const loser = winner === first ? second : first;
      let scored = 0; let conceded = 0;
      for (const score of scoresByMatch[match.match_id] || []) {
        const a = Number(score.entry1_score); const b = Number(score.entry2_score);
        scored += loser === first ? a : b; conceded += loser === first ? b : a;
      }
      losers.push({ ...entrant(match, loser), scored, conceded, diff: scored - conceded });
    }
    losers.sort((a, b) => b.scored - a.scored || b.diff - a.diff || b.conceded - a.conceded);
    return { complete, losers };
  };
  if (limit >= 8) {
    const result = losersFor('Quarterfinals');
    if (result.complete && result.losers.length === 4) result.losers.forEach((row, i) => { ranked[5 + i] = row; });
  }
  if (limit >= 16) {
    const result = losersFor('Round of 16');
    if (result.complete && result.losers.length === 8) result.losers.forEach((row, i) => { ranked[9 + i] = row; });
  }
  return { limit, ranked, podium, fourth };
}

module.exports = { rankRoundRobinRows, buildEliminationPlacements };
