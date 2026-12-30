/**
 * BaitersTracker — reglas del juego en JavaScript puro.
 *
 * Aquí no se importa nada: lo usan la app y las pruebas (`tests/`).
 * La base de datos impone las mismas reglas en `cast_vote`, `admin_set_lineup`, etc.;
 * esto solo sirve para saber qué enseñar en pantalla.
 */

/** La votación abre una hora después del inicio programado. */
export const VOTE_DELAY_MS = 60 * 60 * 1000;

/** Hora por defecto si un partido antiguo no tiene hora guardada. */
export const DEFAULT_KICKOFF_TIME = '21:00';

/* ------------------------------------------------------------------ */
/* Fechas y ventana de votación                                        */
/* ------------------------------------------------------------------ */

/**
 * Inicio programado del partido como Date.
 * Usa `kickoff_at`; si falta, cae a la fecha suelta a las 21:00 locales.
 */
export function kickoffDate(match) {
  if (!match) return null;
  if (match.kickoff_at) {
    const d = new Date(match.kickoff_at);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const day = String(match.played_on || '').slice(0, 10);
  if (!day) return null;
  const d = new Date(`${day}T${DEFAULT_KICKOFF_TIME}:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Momento exacto en que se abre la votación (inicio + 1 h). */
export function voteOpensDate(match) {
  const k = kickoffDate(match);
  return k ? new Date(k.getTime() + VOTE_DELAY_MS) : null;
}

/**
 * ¿Se puede votar ya? Solo importan el estado y la hora:
 * la alineación puede estar a medias, eso no bloquea.
 */
export function votesOpen(match, now = new Date()) {
  if (!match || match.status !== 'open') return false;
  const opens = voteOpensDate(match);
  if (!opens) return true;
  return now.getTime() >= opens.getTime();
}

/** La alineación se puede publicar antes que el marcador. */
export function hasMatchResult(match) {
  return match.result_recorded ?? (match.status === 'closed' || match.goals_a > 0 || match.goals_b > 0);
}

/** Milisegundos que faltan para que abra la votación (0 si ya está abierta). */
export function msUntilVotesOpen(match, now = new Date()) {
  const opens = voteOpensDate(match);
  if (!opens) return 0;
  return Math.max(0, opens.getTime() - now.getTime());
}

/* ------------------------------------------------------------------ */
/* Tramos y equipos                                                    */
/* ------------------------------------------------------------------ */

/**
 * Convierte las filas de `appearances` en una entrada por jugador.
 * Cada jugador puede tener varios tramos (`stints`) si hubo cambio de equipo.
 *
 * @param {Array<{player_id:string, segment?:number, team?:string, goals?:number}>} rows
 * @returns {Map<string, {player_id:string, segment:number, stints:Array, teams:string[],
 *   startTeam:string|null, lastTeam:string|null, switched:boolean, goals:number}>}
 */
export function groupAppearances(rows) {
  const byPlayer = new Map();

  (rows || []).forEach((row) => {
    if (!row || !row.player_id) return;
    const segment = Number(row.segment ?? 1) || 1;
    const goals = Number(row.goals ?? 0) || 0;

    let entry = byPlayer.get(row.player_id);
    if (!entry) {
      entry = { player_id: row.player_id, segment, stints: [], goals: 0, own_goals: 0 };
      byPlayer.set(row.player_id, entry);
    }
    const own_goals = Number(row.own_goals ?? 0) || 0;
    entry.stints.push({ segment, team: row.team || null, goals, own_goals });
    entry.goals += goals;
    entry.own_goals += own_goals;
  });

  byPlayer.forEach((entry) => {
    entry.stints.sort((a, b) => a.segment - b.segment);
    entry.segment = entry.stints[0]?.segment ?? 1;
    entry.teams = [...new Set(entry.stints.map((s) => s.team).filter(Boolean))];
    entry.startTeam = entry.stints.find((s) => s.team)?.team ?? null;
    entry.lastTeam = [...entry.stints].reverse().find((s) => s.team)?.team ?? null;
    entry.switched = entry.teams.length > 1;
  });

  return byPlayer;
}

/** Número de tramos que tiene un partido (1 si no hubo cambios). */
export function segmentCount(rows) {
  return (rows || []).reduce((max, row) => Math.max(max, Number(row?.segment ?? 1) || 1), 1);
}

/** Jugadores de un tramo, separados por equipo. */
export function segmentTeams(rows, segment = 1) {
  const out = { A: [], B: [] };
  (rows || []).forEach((row) => {
    if (!row || (Number(row.segment ?? 1) || 1) !== Number(segment)) return;
    if (row.team === 'A' || row.team === 'B') out[row.team].push(row);
  });
  return out;
}

/**
 * Marcador: goles a favor de cada equipo sumando todos los tramos.
 * Un gol en propia cuenta para el rival.
 * Los goles se guardan en el tramo en el que se marcaron, así que un jugador
 * que cambió de equipo aporta a cada lado lo suyo.
 */
export function scoreFromAppearances(rows) {
  let a = 0;
  let b = 0;
  (rows || []).forEach((row) => {
    const goals = Number(row?.goals ?? 0) || 0;
    const own = Number(row?.own_goals ?? 0) || 0;
    if (row?.team === 'A') {
      a += goals;
      b += own;
    } else if (row?.team === 'B') {
      b += goals;
      a += own;
    }
  });
  return { a, b };
}

/** Nombres de los jugadores que cambiaron de equipo en el partido. */
export function switchedPlayers(rows) {
  return [...groupAppearances(rows).values()].filter((e) => e.switched);
}

/* ------------------------------------------------------------------ */
/* Notas                                                               */
/* ------------------------------------------------------------------ */

/**
 * Media y número de notas por jugador, calculadas en el navegador.
 * Redondeo a dos decimales (lo que se enseña en el detalle).
 */
export function voteSummary(votes) {
  const acc = new Map();
  (votes || []).forEach((v) => {
    if (!v?.target_id || v.score == null) return;
    const score = Number(v.score);
    if (!Number.isFinite(score)) return;
    const entry = acc.get(v.target_id) || { total: 0, count: 0 };
    entry.total += score;
    entry.count += 1;
    acc.set(v.target_id, entry);
  });

  const out = new Map();
  acc.forEach((entry, id) => {
    out.set(id, { avg: Math.round((entry.total / entry.count) * 100) / 100, count: entry.count });
  });
  return out;
}
/* ------------------------------------------------------------------ */
/* Valor de mercado (Opción A, tipo Transfermarkt, €5M–€200M)          */
/* ------------------------------------------------------------------ */

export const MARKET_MIN = 5;
export const MARKET_MAX = 200;
export const MARKET_QUICK_PICKS = [25, 50, 80, 120, 160];

export const MARKET_PARAMS = Object.freeze({
  beta: 1.5,                           // puntos de nota extra exigidos a €200M vs €5M
  kRating: 0.064,                      // sensibilidad base por 1.0 de residuo (calibración ágil)
  bonusMvp: 0.026,                     // +2.6% por MVP (desempate incluido)
  bonusResultMax: 0.018,               // ±1.8% según resultado neto por tramo
  goalCurve: [0, 0.007, 0.013, 0.018], // 0, 1, 2, 3+ goles (rendimiento decreciente)
  emaAlpha: 0.45,                      // peso del partido más reciente en la racha
  streakAmpMax: 0.5,                   // hasta +50% si confirma racha buena o mala
  streakDamp: 0.25,                    // hasta -25% si va contra racha
  baseCapLow: 0.14,                    // tope ±14% en zona baja (€5M)
  baseCapHigh: 0.085,                  // tope ±8.5% en zona alta (€200M)
  topKnee: 160,                        // amortiguación suave solo entre 160M y 200M
  bottomKnee: 25,                      // amortiguación suave solo entre 25M y 5M
  elasticPower: 0.75,
  fullConfidenceVotes: 5,              // nº de votos para confianza 100%
  inactivityGrace: 3,                  // partidos cerrados consecutivos de margen
  inactivityDecay: 0.015,              // -1.5% por partido extra sin jugar
  inactivityFloorRatio: 0.75,          // suelo por ausencias: nunca cae más del 25%
});

function clampMarket(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function medianOf(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Validación de voto de valor inicial: entero entre 5 y 200 (millones).
 * Devuelve el número válido o null.
 */
export function parseMarketInput(raw) {
  const clean = String(raw ?? '').trim().replace(',', '.');
  if (!clean) return null;
  if (!/^\d+(?:\.0+)?$/.test(clean)) return null;
  const n = Number(clean);
  if (!Number.isFinite(n) || n < MARKET_MIN || n > MARKET_MAX) return null;
  return Math.round(n);
}

/**
 * Agrega votos iniciales con protección anti-troleo:
 * - Menos de 5 votos: mediana.
 * - 5 o más votos: media recortada al 15% (mínimo 1 voto por extremo).
 */
export function aggregateSeedVotes(values) {
  const sorted = (values || [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v >= MARKET_MIN && v <= MARKET_MAX)
    .sort((a, b) => a - b);

  if (!sorted.length) return null;
  if (sorted.length < 5) {
    return round2(medianOf(sorted));
  }
  const cut = Math.max(1, Math.floor(sorted.length * 0.15));
  const core = sorted.slice(cut, sorted.length - cut);
  const avg = core.reduce((acc, v) => acc + v, 0) / core.length;
  return round2(clampMarket(avg, MARKET_MIN, MARKET_MAX));
}

function logMarketPos(value) {
  return Math.log(clampMarket(value, MARKET_MIN, MARKET_MAX) / MARKET_MIN) / Math.log(MARKET_MAX / MARKET_MIN);
}

function expectedMatchRating(value, matchAvg, refValue, params = MARKET_PARAMS) {
  const ref = Math.max(MARKET_MIN, refValue || 70);
  const spread = Math.log(clampMarket(value, MARKET_MIN, MARKET_MAX) / ref) / Math.log(MARKET_MAX / MARKET_MIN);
  return matchAvg + params.beta * spread;
}

function marketCapForValue(value, params = MARKET_PARAMS) {
  const pos = logMarketPos(value);
  return params.baseCapLow + (params.baseCapHigh - params.baseCapLow) * pos;
}

function boundaryElasticity(value, deltaPct, params = MARKET_PARAMS) {
  if (deltaPct > 0 && value > params.topKnee) {
    return Math.pow(Math.max(0, (MARKET_MAX - value) / (MARKET_MAX - params.topKnee)), params.elasticPower);
  }
  if (deltaPct < 0 && value < params.bottomKnee) {
    return Math.pow(Math.max(0, (value - MARKET_MIN) / (params.bottomKnee - MARKET_MIN)), params.elasticPower);
  }
  return 1;
}

/**
 * Calcula de forma determinista el valor actual y la evolución histórica
 * de todos los jugadores elegibles (no comodines, con `base_value_m`).
 *
 * @param {Array<{id:string, name?:string, can_vote?:boolean, active?:boolean, base_value_m?:number|null}>} players
 * @param {Array<{id:string, played_on:string, kickoff_at?:string, status:string}>} matches
 * @param {Array<{match_id:string, player_id:string, avg_score?:number|null, votes?:number, goals?:number, wins?:number, draws?:number, losses?:number}>} playerMatchRows
 * @param {Array<{match_id:string, mvp_player_id?:string|null}>} mvpRows
 * @param {{decayEnabled?:boolean, startAfter?:string|null, params?:object}} options
 * @returns {{ byPlayer: Map<string, { id:string, baseValue:number, value:number, displayValue:number, lastDelta:number, lastDeltaPct:number, lastReason:string|null, streak:number, history:Array }>, marketAvg:number|null, trackedMatches:number }}
 */
export function computeMarketHistory(players, matches, playerMatchRows, mvpRows = [], options = {}) {
  const params = { ...MARKET_PARAMS, ...(options.params || {}) };
  const decayEnabled = options.decayEnabled !== false;
  const startAfterMs = options.startAfter ? new Date(options.startAfter).getTime() : null;

  const byPlayer = new Map();
  (players || []).forEach((p) => {
    if (!p || p.can_vote === false) return; // Los comodines quedan fuera por ahora.
    const base = p.base_value_m == null ? null : Number(p.base_value_m);
    if (!Number.isFinite(base) || base < MARKET_MIN || base > MARKET_MAX) return;
    const clampedBase = round2(clampMarket(base, MARKET_MIN, MARKET_MAX));
    byPlayer.set(p.id, {
      id: p.id,
      name: p.name || '',
      active: p.active !== false,
      baseValue: clampedBase,
      value: clampedBase,
      displayValue: Math.round(clampedBase),
      lastDelta: 0,
      lastDeltaPct: 0,
      lastReason: null,
      emaResidual: 0,
      streak: 0,
      missedStreak: 0,
      anchorBeforeMiss: clampedBase,
      history: [],
    });
  });

  if (!byPlayer.size) {
    return { byPlayer, marketAvg: null, trackedMatches: 0 };
  }

  // Agrupar filas de `player_match` por partido
  const rowsByMatch = new Map();
  (playerMatchRows || []).forEach((row) => {
    if (!row || !row.match_id || !row.player_id) return;
    const list = rowsByMatch.get(row.match_id) || [];
    list.push(row);
    rowsByMatch.set(row.match_id, list);
  });

  const mvpByMatch = new Map();
  (mvpRows || []).forEach((m) => {
    if (m?.match_id && m?.mvp_player_id) mvpByMatch.set(m.match_id, m.mvp_player_id);
  });

  // Partidos cerrados en orden cronológico estricto desde `startAfter`
  const orderedMatches = (matches || [])
    .filter((m) => m && m.status === 'closed')
    .filter((m) => {
      if (!Number.isFinite(startAfterMs)) return true;
      const k = kickoffDate(m);
      return k ? k.getTime() >= startAfterMs : false;
    })
    .sort((a, b) => {
      const ka = kickoffDate(a)?.getTime() ?? 0;
      const kb = kickoffDate(b)?.getTime() ?? 0;
      if (ka !== kb) return ka - kb;
      return String(a.id).localeCompare(String(b.id));
    });

  let trackedMatches = 0;

  for (const match of orderedMatches) {
    const matchRows = rowsByMatch.get(match.id) || [];
    const playedIds = new Set(matchRows.map((r) => r.player_id));
    const ratedEntries = matchRows.filter((r) => {
      if (!byPlayer.has(r.player_id)) return false;
      const score = Number(r.avg_score);
      const votes = Number(r.votes ?? 0);
      return Number.isFinite(score) && votes > 0;
    });

    if (!ratedEntries.length) continue;
    trackedMatches += 1;

    const matchAvg = ratedEntries.reduce((s, e) => s + Number(e.avg_score), 0) / ratedEntries.length;
    const refValue = medianOf(ratedEntries.map((e) => byPlayer.get(e.player_id).value)) || 70;
    const mvpId = mvpByMatch.get(match.id) || null;

    // Compensación de deriva: media de bonos positivos de MVP y goles en este partido
    const totalBonusPool = ratedEntries.reduce((sum, e) => {
      const gIdx = Math.min(Math.max(0, Number(e.goals ?? 0)), params.goalCurve.length - 1);
      return sum + (e.player_id === mvpId ? params.bonusMvp : 0) + params.goalCurve[gIdx];
    }, 0);
    const matchAvgBonus = totalBonusPool / ratedEntries.length;

    for (const e of ratedEntries) {
      const p = byPlayer.get(e.player_id);
      const prevVal = p.value;
      const score = Number(e.avg_score);
      const votesCount = Number(e.votes ?? 0);
      const goals = Math.max(0, Number(e.goals ?? 0));
      const isMvp = e.player_id === mvpId;

      const expected = expectedMatchRating(prevVal, matchAvg, refValue, params);
      const rawResidual = score - expected;
      const confidence = Math.min(1, Math.sqrt(votesCount / params.fullConfidenceVotes));

      // Multiplicador de racha (EMA de residuos previos)
      let streakMult = 1;
      if (Math.abs(p.emaResidual) >= 0.15) {
        const strength = clampMarket(Math.abs(p.emaResidual) / 1.2, 0, 1);
        if (Math.sign(rawResidual) === Math.sign(p.emaResidual)) {
          streakMult = 1 + params.streakAmpMax * strength;
        } else {
          streakMult = 1 - params.streakDamp * strength;
        }
      }

      const pctRating = rawResidual * params.kRating * confidence * streakMult;
      const pctMvp = isMvp ? params.bonusMvp : 0;

      const wins = Math.max(0, Number(e.wins ?? 0));
      const draws = Math.max(0, Number(e.draws ?? 0));
      const losses = Math.max(0, Number(e.losses ?? 0));
      const totalStints = wins + draws + losses;
      const resultNet = totalStints > 0 ? (wins - losses) / totalStints : 0;
      const pctResult = resultNet * params.bonusResultMax;

      const gIdx = Math.min(goals, params.goalCurve.length - 1);
      const pctGoals = params.goalCurve[gIdx];

      const centeredPct = pctRating + pctMvp + pctResult + pctGoals - matchAvgBonus;
      const cap = marketCapForValue(prevVal, params);
      const cappedPct = clampMarket(centeredPct, -cap, cap);
      const effectivePct = cappedPct * boundaryElasticity(prevVal, cappedPct, params);

      const nextVal = clampMarket(round2(prevVal * (1 + effectivePct)), MARKET_MIN, MARKET_MAX);
      const diff = round2(nextVal - prevVal);

      p.value = nextVal;
      p.displayValue = Math.round(nextVal);
      p.lastDelta = diff;
      p.lastDeltaPct = prevVal > 0 ? round2((diff / prevVal) * 100) : 0;
      p.lastReason = 'partido';
      p.emaResidual = params.emaAlpha * rawResidual + (1 - params.emaAlpha) * p.emaResidual;
      p.streak = round2(p.emaResidual);
      p.missedStreak = 0;
      p.anchorBeforeMiss = nextVal;

      p.history.push({
        match_id: match.id,
        played_on: match.played_on,
        reason: 'partido',
        prevValue: prevVal,
        nextValue: nextVal,
        delta: diff,
        deltaPct: prevVal > 0 ? round2((diff / prevVal) * 100) : 0,
        score: round2(score),
        expected: round2(expected),
        residual: round2(rawResidual),
        streakMult: round2(streakMult),
        confidence: round2(confidence),
        isMvp,
        goals,
        breakdown: {
          rating: round2(pctRating * 100),
          mvp: round2(pctMvp * 100),
          result: round2(pctResult * 100),
          goals: round2(pctGoals * 100),
          drag: round2(-matchAvgBonus * 100),
          capped: Math.abs(centeredPct) > cap,
        },
      });
    }

    // Decaimiento suave por inactividad (solo jugadores activos ausentes)
    if (decayEnabled) {
      for (const [id, p] of byPlayer.entries()) {
        if (!p.active || playedIds.has(id)) continue;
        p.missedStreak += 1;
        if (p.missedStreak > params.inactivityGrace) {
          const floor = Math.max(MARKET_MIN, round2(p.anchorBeforeMiss * params.inactivityFloorRatio));
          if (p.value > floor) {
            const prevVal = p.value;
            const nextVal = Math.max(floor, round2(prevVal * (1 - params.inactivityDecay)));
            const diff = round2(nextVal - prevVal);
            p.value = nextVal;
            p.displayValue = Math.round(nextVal);
            p.lastDelta = diff;
            p.lastDeltaPct = prevVal > 0 ? round2((diff / prevVal) * 100) : 0;
            p.lastReason = 'inactividad';
            p.history.push({
              match_id: match.id,
              played_on: match.played_on,
              reason: 'inactividad',
              missedStreak: p.missedStreak,
              prevValue: prevVal,
              nextValue: nextVal,
              delta: diff,
              deltaPct: prevVal > 0 ? round2((diff / prevVal) * 100) : 0,
            });
          }
        }
      }
    }
  }

  const allValues = [...byPlayer.values()].filter((p) => p.active).map((p) => p.value);
  const marketAvg = allValues.length
    ? round2(allValues.reduce((a, b) => a + b, 0) / allValues.length)
    : null;

  return { byPlayer, marketAvg, trackedMatches };
}

/**
 * Suma el valor de mercado de los jugadores de un partido separados por equipo (A y B).
 * Los comodines o jugadores sin valor base se contabilizan aparte en `excluded`.
 */
export function teamMarketTotals(entries, marketByPlayer) {
  const out = { A: 0, B: 0, countA: 0, countB: 0, excludedA: 0, excludedB: 0 };
  if (!marketByPlayer) return out;
  (entries || []).forEach((e) => {
    const team = e?.team || e?.startTeam;
    if (team !== 'A' && team !== 'B') return;
    const pid = e?.player_id || e?.id;
    const mv = pid ? marketByPlayer.get(pid) : null;
    if (!mv) {
      if (team === 'A') out.excludedA += 1;
      else out.excludedB += 1;
      return;
    }
    if (team === 'A') {
      out.A += mv.displayValue;
      out.countA += 1;
    } else {
      out.B += mv.displayValue;
      out.countB += 1;
    }
  });
  return out;
}
