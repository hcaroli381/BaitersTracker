/**
 * Pruebas de las reglas puras (JavaScript). No necesitan base de datos.
 * Ejecutar: `cd tests && npm test`
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VOTE_DELAY_MS,
  kickoffDate,
  voteOpensDate,
  votesOpen,
  msUntilVotesOpen,
  groupAppearances,
  segmentCount,
  segmentTeams,
  scoreFromAppearances,
  switchedPlayers,
  voteSummary,
  MARKET_MIN,
  MARKET_MAX,
  parseMarketInput,
  aggregateSeedVotes,
  computeMarketHistory,
  teamMarketTotals,
} from '../assets/js/rules.js';

/* ------------------------------------------------------------------ */
/* Ventana de votación                                                 */
/* ------------------------------------------------------------------ */

test('la votación abre exactamente una hora después del inicio', () => {
  const match = { id: 'm1', status: 'open', kickoff_at: '2026-11-05T20:00:00.000Z' };
  assert.equal(VOTE_DELAY_MS, 60 * 60 * 1000);
  assert.equal(voteOpensDate(match).toISOString(), '2026-11-05T21:00:00.000Z');

  const before = new Date('2026-11-05T20:59:59.000Z');
  const exactly = new Date('2026-11-05T21:00:00.000Z');
  assert.equal(votesOpen(match, before), false, 'un segundo antes no se vota');
  assert.equal(votesOpen(match, exactly), true, 'a la hora exacta sí');
  assert.equal(msUntilVotesOpen(match, before), 1000);
});

test('recién creado el partido no se puede votar', () => {
  const now = new Date('2026-11-05T18:00:00.000Z');
  const match = { status: 'open', kickoff_at: '2026-11-05T20:00:00.000Z' };
  assert.equal(votesOpen(match, now), false);
});

test('un partido cerrado no se vota aunque haya pasado la hora', () => {
  const match = { status: 'closed', kickoff_at: '2026-11-05T10:00:00.000Z' };
  assert.equal(votesOpen(match, new Date('2026-11-20T10:00:00.000Z')), false);
});

test('sin hora guardada se usa la fecha a las 21:00 locales', () => {
  const match = { status: 'open', played_on: '2026-11-07' };
  const kick = kickoffDate(match);
  assert.equal(kick.getFullYear(), 2026);
  assert.equal(kick.getDate(), 7);
  assert.equal(kick.getHours(), 21);
  assert.equal(kick.getMinutes(), 0);
});

test('sin fecha no se bloquea la votación', () => {
  assert.equal(votesOpen({ status: 'open' }, new Date()), true);
});

/* ------------------------------------------------------------------ */
/* Tramos y equipos                                                    */
/* ------------------------------------------------------------------ */

const SPLIT = [
  // Tramo 1: A = p1, p2 · B = p3, p4
  { player_id: 'p1', segment: 1, team: 'A', goals: 1 },
  { player_id: 'p2', segment: 1, team: 'A', goals: 0 },
  { player_id: 'p3', segment: 1, team: 'B', goals: 2 },
  { player_id: 'p4', segment: 1, team: 'B', goals: 0 },
  // Cambio de equipo: p1 se va a B y p4 a A
  { player_id: 'p1', segment: 2, team: 'B', goals: 1 },
  { player_id: 'p2', segment: 2, team: 'A', goals: 0 },
  { player_id: 'p3', segment: 2, team: 'B', goals: 0 },
  { player_id: 'p4', segment: 2, team: 'A', goals: 1 },
];

test('el marcador suma los goles de todos los tramos por equipo', () => {
  // A: 1 (p1 en tramo 1) + 1 (p4 en tramo 2) = 2
  // B: 2 (p3 en tramo 1) + 1 (p1 en tramo 2) = 3
  assert.deepEqual(scoreFromAppearances(SPLIT), { a: 2, b: 3 });
});

test('un jugador que cambia de equipo conserva sus goles y sus tramos', () => {
  const grouped = groupAppearances(SPLIT);
  const p1 = grouped.get('p1');
  assert.equal(p1.goals, 2);
  assert.equal(p1.stints.length, 2);
  assert.deepEqual(p1.teams, ['A', 'B']);
  assert.equal(p1.startTeam, 'A');
  assert.equal(p1.lastTeam, 'B');
  assert.equal(p1.switched, true);

  const p2 = grouped.get('p2');
  assert.equal(p2.switched, false);
  assert.equal(p2.goals, 0);
  assert.deepEqual(p2.teams, ['A']);
});

test('los tramos conservan quién jugaba en cada equipo', () => {
  assert.equal(segmentCount(SPLIT), 2);
  const first = segmentTeams(SPLIT, 1);
  assert.deepEqual(first.A.map((r) => r.player_id), ['p1', 'p2']);
  assert.deepEqual(first.B.map((r) => r.player_id), ['p3', 'p4']);

  const second = segmentTeams(SPLIT, 2);
  assert.deepEqual(second.A.map((r) => r.player_id), ['p2', 'p4']);
  assert.deepEqual(second.B.map((r) => r.player_id), ['p1', 'p3']);
});

test('sin cambios de equipo todo queda en un tramo', () => {
  const rows = [
    { player_id: 'p1', team: 'A', goals: 2 },
    { player_id: 'p2', team: 'B', goals: 1 },
  ];
  assert.equal(segmentCount(rows), 1);
  assert.equal(groupAppearances(rows).get('p1').switched, false);
  assert.deepEqual(scoreFromAppearances(rows), { a: 2, b: 1 });
});

test('lista solo a quien de verdad cambió de equipo', () => {
  // p1 (A→B) y p4 (B→A) cambiaron; p2 y p3 siguen en el suyo.
  assert.deepEqual(
    switchedPlayers(SPLIT).map((p) => p.player_id),
    ['p1', 'p4']
  );
});

/* ------------------------------------------------------------------ */
/* Notas                                                               */
/* ------------------------------------------------------------------ */

test('media de notas por jugador, redondeada a dos decimales', () => {
  const summary = voteSummary([
    { voter_id: 'a', target_id: 'p1', score: 8 },
    { voter_id: 'b', target_id: 'p1', score: 9 },
    { voter_id: 'c', target_id: 'p1', score: 7 },
    { voter_id: 'a', target_id: 'p2', score: 5 },
  ]);
  assert.deepEqual(summary.get('p1'), { avg: 8, count: 3 });
  assert.deepEqual(summary.get('p2'), { avg: 5, count: 1 });
  assert.equal(summary.get('p3'), undefined);
});

test('la media con decimales no se rompe', () => {
  const summary = voteSummary([
    { target_id: 'p1', score: 7 },
    { target_id: 'p1', score: 8 },
    { target_id: 'p1', score: 8 },
  ]);
  assert.equal(summary.get('p1').avg, 7.67);
});

/* ------------------------------------------------------------------ */
/* Valor de mercado (Opción A, €5M–€200M)                              */
/* ------------------------------------------------------------------ */

test('parseMarketInput acepta enteros de 5 a 200 y rechaza el resto', () => {
  assert.equal(MARKET_MIN, 5);
  assert.equal(MARKET_MAX, 200);
  assert.equal(parseMarketInput('5'), 5);
  assert.equal(parseMarketInput('97'), 97);
  assert.equal(parseMarketInput('200'), 200);
  assert.equal(parseMarketInput(' 120 '), 120);
  assert.equal(parseMarketInput('4'), null);
  assert.equal(parseMarketInput('201'), null);
  assert.equal(parseMarketInput(''), null);
  assert.equal(parseMarketInput('85.5'), null);
  assert.equal(parseMarketInput('abc'), null);
});

test('aggregateSeedVotes neutraliza troleos con mediana (<5) y media recortada (>=5)', () => {
  assert.equal(aggregateSeedVotes([]), null);
  assert.equal(aggregateSeedVotes([50, 60, 200]), 60);
  assert.equal(aggregateSeedVotes([140, 150, 155, 145, 160, 150, 148, 152, 5]), 148.57);
  assert.equal(aggregateSeedVotes([45, 50, 55, 50, 48, 52, 50, 45, 200]), 50);
  assert.equal(aggregateSeedVotes([15, 20, 18, 22, 17, 19, 5, 200]), 18.5);
});

test('computeMarketHistory aplica expectativa por precio, racha, MVP, goles y excluye comodines', () => {
  const players = [
    { id: 'mati', name: 'Mati', can_vote: true, active: true, base_value_m: 97 },
    { id: 'lucas', name: 'Lucas', can_vote: true, active: true, base_value_m: 50 },
    { id: 'r1', name: 'R1', can_vote: true, active: true, base_value_m: 70 },
    { id: 'r2', name: 'R2', can_vote: true, active: true, base_value_m: 70 },
    { id: 'r3', name: 'R3', can_vote: true, active: true, base_value_m: 70 },
    { id: 'r4', name: 'R4', can_vote: true, active: true, base_value_m: 70 },
    { id: 'com', name: 'Comodin', can_vote: false, active: true, base_value_m: 80 },
  ];
  const matches = [
    { id: 'm1', played_on: '2026-12-01', kickoff_at: '2026-12-01T20:00:00Z', status: 'closed' },
    { id: 'm2', played_on: '2026-12-08', kickoff_at: '2026-12-08T20:00:00Z', status: 'closed' },
  ];
  const pmRows = [
    { match_id: 'm1', player_id: 'mati', avg_score: 5.0, votes: 6, goals: 0, wins: 0, draws: 0, losses: 1 },
    { match_id: 'm1', player_id: 'lucas', avg_score: 8.0, votes: 6, goals: 1, wins: 1, draws: 0, losses: 0 },
    { match_id: 'm1', player_id: 'r1', avg_score: 6.7, votes: 6, goals: 0, wins: 0, draws: 0, losses: 1 },
    { match_id: 'm1', player_id: 'r2', avg_score: 6.8, votes: 6, goals: 1, wins: 1, draws: 0, losses: 0 },
    { match_id: 'm1', player_id: 'r3', avg_score: 6.6, votes: 6, goals: 0, wins: 0, draws: 0, losses: 1 },
    { match_id: 'm1', player_id: 'r4', avg_score: 6.9, votes: 6, goals: 0, wins: 1, draws: 0, losses: 0 },

    { match_id: 'm2', player_id: 'mati', avg_score: 4.8, votes: 6, goals: 0, wins: 0, draws: 0, losses: 1 },
    { match_id: 'm2', player_id: 'lucas', avg_score: 8.2, votes: 6, goals: 1, wins: 1, draws: 0, losses: 0 },
    { match_id: 'm2', player_id: 'r1', avg_score: 6.8, votes: 6, goals: 0, wins: 0, draws: 0, losses: 1 },
    { match_id: 'm2', player_id: 'r2', avg_score: 6.6, votes: 6, goals: 0, wins: 1, draws: 0, losses: 0 },
    { match_id: 'm2', player_id: 'r3', avg_score: 6.7, votes: 6, goals: 0, wins: 0, draws: 0, losses: 1 },
    { match_id: 'm2', player_id: 'r4', avg_score: 6.8, votes: 6, goals: 1, wins: 1, draws: 0, losses: 0 },
  ];
  const mvps = [
    { match_id: 'm1', mvp_player_id: 'lucas' },
    { match_id: 'm2', mvp_player_id: 'lucas' },
  ];

  const res = computeMarketHistory(players, matches, pmRows, mvps);
  assert.equal(res.byPlayer.has('com'), false, 'comodín fuera del mercado');
  assert.equal(res.trackedMatches, 2);

  const mati = res.byPlayer.get('mati');
  const lucas = res.byPlayer.get('lucas');
  assert.ok(mati.value < 82 && mati.value > 75, `Mati debería bajar fuerte tras dos malos: ${mati.value}`);
  assert.ok(lucas.value > 59 && lucas.value < 65, `Lucas debería subir fuerte tras dos 8+ con MVP: ${lucas.value}`);
  assert.ok(lucas.history[1].streakMult > 1, 'la segunda jornada amplifica por racha');
  assert.ok(mati.history[1].streakMult > 1, 'la mala racha también amplifica la bajada');
});

test('computeMarketHistory respeta startAfter e inactividad con suelo del 75%', () => {
  const players = [
    { id: 'absent', name: 'Ausente', can_vote: true, active: true, base_value_m: 100 },
    { id: 'p1', name: 'P1', can_vote: true, active: true, base_value_m: 80 },
    { id: 'p2', name: 'P2', can_vote: true, active: true, base_value_m: 80 },
  ];
  const matches = Array.from({ length: 6 }, (_, i) => ({
    id: `m${i + 1}`,
    played_on: `2026-12-${String(i + 1).padStart(2, '0')}`,
    kickoff_at: `2026-12-${String(i + 1).padStart(2, '0')}T20:00:00Z`,
    status: 'closed',
  }));
  const pmRows = matches.flatMap((m) => [
    { match_id: m.id, player_id: 'p1', avg_score: 7, votes: 5, goals: 0, wins: 1, draws: 0, losses: 0 },
    { match_id: m.id, player_id: 'p2', avg_score: 7, votes: 5, goals: 0, wins: 0, draws: 0, losses: 1 },
  ]);

  // startAfter después de m3: solo 3 partidos nuevos, no debe activar inactividad
  const resAfter = computeMarketHistory(players, matches, pmRows, [], {
    startAfter: '2026-12-04T00:00:00Z',
    decayEnabled: true,
  });
  assert.equal(resAfter.trackedMatches, 3);
  assert.equal(resAfter.byPlayer.get('absent').value, 100);

  // Sin startAfter: 6 ausencias -> baja a partir de la 4ª (3 bajadas de -1.5%)
  const resAll = computeMarketHistory(players, matches, pmRows, [], { decayEnabled: true });
  const absent = resAll.byPlayer.get('absent');
  assert.ok(absent.value < 96 && absent.value >= 75, `inactividad suave: ${absent.value}`);
  assert.equal(absent.lastReason, 'inactividad');
});

test('computeMarketHistory nunca supera 200M ni baja de 5M y suma equipos excluyendo comodines', () => {
  const players = [
    { id: 'god', name: 'God', can_vote: true, active: true, base_value_m: 185 },
    { id: 'low', name: 'Low', can_vote: true, active: true, base_value_m: 10 },
    { id: 'n1', name: 'N1', can_vote: true, active: true, base_value_m: 70 },
    { id: 'com', name: 'Com', can_vote: false, active: true, base_value_m: 90 },
  ];
  const matches = Array.from({ length: 15 }, (_, i) => ({
    id: `m${i + 1}`,
    played_on: `2026-12-${String(i + 1).padStart(2, '0')}`,
    kickoff_at: `2026-12-${String(i + 1).padStart(2, '0')}T20:00:00Z`,
    status: 'closed',
  }));
  const pmRows = matches.flatMap((m) => [
    { match_id: m.id, player_id: 'god', avg_score: 10, votes: 8, goals: 3, wins: 1, draws: 0, losses: 0 },
    { match_id: m.id, player_id: 'low', avg_score: 1, votes: 8, goals: 0, wins: 0, draws: 0, losses: 1 },
    { match_id: m.id, player_id: 'n1', avg_score: 6.5, votes: 8, goals: 0, wins: 1, draws: 0, losses: 0 },
  ]);
  const mvps = matches.map((m) => ({ match_id: m.id, mvp_player_id: 'god' }));

  const res = computeMarketHistory(players, matches, pmRows, mvps);
  assert.ok(res.byPlayer.get('god').value <= 200);
  assert.ok(res.byPlayer.get('low').value >= 5);

  const totals = teamMarketTotals(
    [
      { player_id: 'god', team: 'A' },
      { player_id: 'com', team: 'A' },
      { player_id: 'n1', team: 'B' },
    ],
    res.byPlayer
  );
  assert.equal(totals.excludedA, 1);
  assert.equal(totals.countA, 1);
  assert.equal(totals.countB, 1);
});
