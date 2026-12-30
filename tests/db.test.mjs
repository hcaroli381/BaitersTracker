/**
 * Pruebas de la base de datos con PGlite (PostgreSQL real en WASM).
 *
 * Monta una reconstrucción del esquema (tests/sql/base-schema.sql), aplica las
 * migraciones de `supabase/migrations/` y comprueba las reglas nuevas:
 *
 *   1. La votación abre una hora después del inicio programado.
 *   2. Los equipos se pueden poner antes, durante y después del partido.
 *   3. «¿Hubo cambio de equipo?» divide el partido en tramos sin romper
 *      el marcador ni las estadísticas.
 *   4. Un empate en la mejor nota se desempata con una votación de los
 *      jugadores del partido que tengan voto (los comodines no).
 *
 * No toca Supabase ni la web en producción.
 * Ejecutar: `cd tests && npm test`
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const MIGRATIONS = [
  'supabase/migrations/20261105_01_vote_window.sql',
  'supabase/migrations/20261105_02_team_splits.sql',
  'supabase/migrations/20261105_03_mvp_tiebreak.sql',
  'supabase/migrations/20261105_04_pick_rules.sql',
  'supabase/migrations/20261106_07_device_hash_consistency.sql',
  'supabase/migrations/20261109_08_segment_results.sql',
  'supabase/migrations/20261109_09_free_claim.sql',
  'supabase/migrations/20261119_10_goal_window.sql',
  'supabase/migrations/20261119_11_recorded_results.sql',
  'supabase/migrations/20261230_14_market_values.sql',
];

const CHRONICLES = 'supabase/migrations/20261206_12_match_chronicles.sql';
const MATCH_ARCHIVE = 'supabase/migrations/20261208135543_match_archive_and_vote_privacy.sql';
const OWN_GOALS = 'supabase/migrations/20261227_13_own_goals.sql';
const ADMIN = 'admin';

/** Base de datos nueva, con el esquema y las migraciones aplicadas. */
async function freshDb() {
  const db = new PGlite();
  await db.exec(await readFile(join(HERE, 'sql/base-schema.sql'), 'utf8'));
  for (const file of MIGRATIONS) {
    await db.exec(await readFile(join(ROOT, file), 'utf8'));
  }
  await db.exec(await readFile(join(ROOT, CHRONICLES), 'utf8'));
  await db.exec(await readFile(join(ROOT, MATCH_ARCHIVE), 'utf8'));
  await db.exec(await readFile(join(ROOT, OWN_GOALS), 'utf8'));
  await db.exec(`grant select on public.players, public.matches, public.appearances, public.votes to authenticated`);
  await db.exec(`insert into private.admin (id, pw_hash) values (1, 'plain:${ADMIN}')`);
  return db;
}

/** Jugador con token de dispositivo ya vinculado. */
async function addPlayer(db, name, { token = `tok-${name}`, canVote = true } = {}) {
  const res = await db.query(
    `insert into public.players (name, device_hash, can_vote)
     values ($1, md5($2), $3) returning id`,
    [name, token, canVote]
  );
  return res.rows[0].id;
}

async function createMatch(db, { date = '2026-11-05', kickoff = null } = {}) {
  const res = await db.query(
    `select public.admin_create_match($1, $2::date, $3::timestamptz) as id`,
    [ADMIN, date, kickoff]
  );
  return res.rows[0].id;
}

async function rejects(promise, pattern) {
  await assert.rejects(promise, (err) => {
    const msg = String(err?.message || err);
    assert.match(msg, pattern, `mensaje inesperado: ${msg}`);
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* 1. Ventana de votación                                              */
/* ------------------------------------------------------------------ */

test('admin: la alineación se puede preparar y los goles se guardan a partir de la hora exacta', async () => {
  const db = await freshDb();
  try {
    const a = await addPlayer(db, 'Ana');
    const b = await addPlayer(db, 'Bruno');
    const match = await createMatch(db, { kickoff: new Date().toISOString() });
    await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, match, a]);
    await db.query(`select public.admin_set_lineup($1,$2,$3,'B')`, [ADMIN, match, b]);
    await rejects(db.query(`select public.admin_set_goals($1,$2,$3,11)`, [ADMIN, match, a]), /una hora después/);

    await db.transaction(async (tx) => {
      await tx.query(`update public.matches set kickoff_at = now() - interval '1 hour' where id = $1`, [match]);
      await tx.query(`select public.admin_set_goals($1,$2,$3,11)`, [ADMIN, match, a]);
      await tx.query(`select public.admin_set_goals($1,$2,$3,12)`, [ADMIN, match, b]);
      const score = await tx.query(`select goals_a, goals_b from public.match_summary where id = $1`, [match]);
      assert.deepEqual(score.rows, [{ goals_a: 11, goals_b: 12 }]);
    });
  } finally {
    await db.close();
  }
});

test('cast_vote: no se vota hasta una hora después del inicio', async () => {
  const db = await freshDb();
  const a = await addPlayer(db, 'Ana');
  const b = await addPlayer(db, 'Bruno');

  // Inicio dentro de 2 h → voto bloqueado
  const future = await createMatch(db, { kickoff: new Date(Date.now() + 2 * 3600_000).toISOString() });
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, future, a]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B')`, [ADMIN, future, b]);

  await rejects(
    db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Ana', future, b]),
    /una hora después del inicio/
  );

  // El error dice cuándo abre: DD/MM a las HH:MM
  await db.query(`select 1`).then(async () => {
    const opens = await db.query(`select private.vote_opens_at($1) as at`, [future]);
    const expected = await db.query(
      `select to_char($1::timestamptz at time zone 'Europe/Madrid', 'DD/MM a las HH24:MI') as label`,
      [opens.rows[0].at]
    );
    await assert.rejects(db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Ana', future, b]), (err) =>
      String(err.message).includes(expected.rows[0].label)
    );
  });

  // Partido empezado hace 2 h → votación abierta
  const past = await createMatch(db, { kickoff: new Date(Date.now() - 2 * 3600_000).toISOString() });
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, past, a]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B')`, [ADMIN, past, b]);
  await db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Ana', past, b]);

  const votes = await db.query(`select score from public.votes where match_id = $1`, [past]);
  assert.equal(votes.rows.length, 1);
  await db.close();
});

test('cast_vote: justo en el límite (inicio + 1 h) se permite', async () => {
  const db = await freshDb();
  const a = await addPlayer(db, 'Ana');
  const b = await addPlayer(db, 'Bruno');

  const match = await createMatch(db, { kickoff: new Date(Date.now() - 3600_000 - 5_000).toISOString() });
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, match, a]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B')`, [ADMIN, match, b]);

  const open = await db.query(`select private.votes_are_open($1) as ok`, [match]);
  assert.equal(open.rows[0].ok, true);
  await db.query(`select public.cast_vote($1,$2,$3,9::smallint)`, ['tok-Ana', match, b]);
  await db.close();
});

test('cast_vote conserva las demás reglas (comodín, autovoto, repetido, cerrado)', async () => {
  const db = await freshDb();
  const a = await addPlayer(db, 'Ana');
  const b = await addPlayer(db, 'Bruno');
  const wild = await addPlayer(db, 'Comodin', { canVote: false });

  const match = await createMatch(db, { kickoff: new Date(Date.now() - 3 * 3600_000).toISOString() });
  for (const [id, team] of [
    [a, 'A'],
    [b, 'B'],
    [wild, 'B'],
  ]) {
    await db.query(`select public.admin_set_lineup($1,$2,$3,$4)`, [ADMIN, match, id, team]);
  }

  await rejects(db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Comodin', match, a]), /comodines no votan/);
  await rejects(db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Ana', match, a]), /votarte a ti mismo/);
  await db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Ana', match, b]);
  await rejects(db.query(`select public.cast_vote($1,$2,$3,7::smallint)`, ['tok-Ana', match, b]), /Ya has votado/);

  await db.query(`select public.admin_set_match_status($1,$2,'closed')`, [ADMIN, match]);
  await rejects(db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Bruno', match, a]), /está cerrada/);
  await db.close();
});

test('admin_create_match guarda la hora y match_summary la publica', async () => {
  const db = await freshDb();
  const kickoff = '2026-11-08T21:30:00.000Z';
  const id = await createMatch(db, { date: '2026-11-08', kickoff });

  const row = await db.query(
    `select kickoff_at, votes_open_at, goals_a, goals_b, segments from public.match_summary where id = $1`,
    [id]
  );
  assert.equal(new Date(row.rows[0].kickoff_at).toISOString(), kickoff);
  assert.equal(new Date(row.rows[0].votes_open_at).toISOString(), '2026-11-08T22:30:00.000Z');
  assert.equal(row.rows[0].goals_a, 0);
  assert.equal(row.rows[0].segments, 1);
  await db.close();
});

test('admin_create_match sin hora usa las 21:00 del día del partido', async () => {
  const db = await freshDb();
  const id = await createMatch(db, { date: '2026-11-08' });
  const row = await db.query(
    `select to_char(kickoff_at at time zone 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') as local
       from public.matches where id = $1`,
    [id]
  );
  assert.equal(row.rows[0].local, '2026-11-08 21:00');
  await db.close();
});

test('mover el día conserva la hora del partido', async () => {
  const db = await freshDb();
  const id = await createMatch(db, { date: '2026-11-08', kickoff: '2026-11-08T20:15:00.000Z' });

  await db.query(`select public.admin_set_match_date($1,$2,$3::date)`, [ADMIN, id, '2026-11-15']);
  const row = await db.query(
    `select to_char(played_on, 'YYYY-MM-DD') as played_on,
            to_char(kickoff_at at time zone 'Europe/Madrid', 'HH24:MI') as local
       from public.matches where id = $1`,
    [id]
  );
  assert.equal(row.rows[0].played_on, '2026-11-15');
  // 20:15 UTC en noviembre = 21:15 en Madrid
  assert.equal(row.rows[0].local, '21:15');
  await db.close();
});

/* ------------------------------------------------------------------ */
/* 2. Equipos cuando quiera                                            */
/* ------------------------------------------------------------------ */

test('una alineación sin marcador no cuenta, pero un 0–0 guardado sí', async () => {
  const db = await freshDb();
  try {
    const player = await addPlayer(db, 'Ana');
    const played = await createMatch(db, { kickoff: '2026-11-05T19:00:00Z' });
    const pending = await createMatch(db, { kickoff: '2026-11-06T19:00:00Z' });
    await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, played, player]);
    await db.query(`select public.admin_set_lineup($1,$2,$3,'B')`, [ADMIN, pending, player]);

    const stats = () => db.query(`select played, conceded_pm::float8 from public.player_stats where id = $1`, [player]);
    assert.deepEqual((await stats()).rows, [{ played: 0, conceded_pm: null }]);

    await db.query(`select public.admin_set_goals($1,$2,$3,0)`, [ADMIN, played, player]);
    assert.deepEqual((await stats()).rows, [{ played: 1, conceded_pm: 0 }]);
    const summary = await db.query(`select result_recorded from public.match_summary where id = $1`, [played]);
    assert.equal(summary.rows[0].result_recorded, true);
  } finally {
    await db.close();
  }
});

test('los equipos se pueden poner antes, durante y después del partido', async () => {
  const db = await freshDb();
  const a = await addPlayer(db, 'Ana');
  const b = await addPlayer(db, 'Bruno');

  const future = await createMatch(db, { kickoff: new Date(Date.now() + 48 * 3600_000).toISOString() });
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, future, a]);
  await rejects(db.query(`select public.admin_set_goals($1,$2,$3,2::smallint)`, [ADMIN, future, a]), /una hora después/);

  const closed = await createMatch(db, { kickoff: new Date(Date.now() - 72 * 3600_000).toISOString() });
  await db.query(`select public.admin_set_match_status($1,$2,'closed')`, [ADMIN, closed]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B')`, [ADMIN, closed, b]);
  await db.query(`select public.admin_set_goals($1,$2,$3,3::smallint)`, [ADMIN, closed, b]);

  const rows = await db.query(
    `select match_id, team, goals from public.appearances order by match_id`
  );
  assert.equal(rows.rows.length, 2);
  const futureRow = rows.rows.find((r) => r.match_id === future);
  assert.deepEqual({ team: futureRow.team, goals: futureRow.goals }, { team: 'A', goals: 0 });
  const closedRow = rows.rows.find((r) => r.match_id === closed);
  assert.deepEqual({ team: closedRow.team, goals: closedRow.goals }, { team: 'B', goals: 3 });
  await db.close();
});

test('sin equipo no se pueden poner goles y el admin es obligatorio', async () => {
  const db = await freshDb();
  const a = await addPlayer(db, 'Ana');
  const match = await createMatch(db);

  await rejects(db.query(`select public.admin_set_goals($1,$2,$3,1::smallint)`, [ADMIN, match, a]), /Asigna equipo/);
  await rejects(db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, ['mala', match, a]), /Contraseña de admin/);
  await rejects(db.query(`select public.admin_set_lineup($1,$2,$3,'X')`, [ADMIN, match, a]), /Equipo no válido/);
  await db.close();
});

/* ------------------------------------------------------------------ */
/* 3. ¿Hubo cambio de equipo?                                          */
/* ------------------------------------------------------------------ */

/**
 * Escenario: 4 jugadores, 0-2 al descanso, cambio de equipo y 1-1 después.
 * Global: Oscuros 2 - 3 Claros.
 */
async function splitScenario() {
  const db = await freshDb();
  const players = {};
  for (const name of ['Ana', 'Bruno', 'Carla', 'Diego']) {
    players[name] = await addPlayer(db, name);
  }
  const match = await createMatch(db, { kickoff: new Date(Date.now() - 4 * 3600_000).toISOString() });

  // Tramo 1
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A',1)`, [ADMIN, match, players.Ana]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A',1)`, [ADMIN, match, players.Bruno]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B',1)`, [ADMIN, match, players.Carla]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B',1)`, [ADMIN, match, players.Diego]);

  await db.query(`select public.admin_set_goals($1,$2,$3,1,1)`, [ADMIN, match, players.Ana]);
  await db.query(`select public.admin_set_goals($1,$2,$3,2,1)`, [ADMIN, match, players.Carla]);

  return { db, match, players };
}

test('«hubo cambio de equipo» abre un tramo nuevo con los equipos actuales', async () => {
  const { db, match } = await splitScenario();

  const res = await db.query(`select public.admin_split_match($1,$2) as segment`, [ADMIN, match]);
  assert.equal(res.rows[0].segment, 2);

  const rows = await db.query(
    `select segment, team, coalesce(sum(goals), 0)::int as goals, count(*)::int as players
       from public.appearances where match_id = $1 group by segment, team order by segment, team`,
    [match]
  );
  assert.deepEqual(rows.rows, [
    { segment: 1, team: 'A', goals: 1, players: 2 },
    { segment: 1, team: 'B', goals: 2, players: 2 },
    { segment: 2, team: 'A', goals: 0, players: 2 },
    { segment: 2, team: 'B', goals: 0, players: 2 },
  ]);
  await db.close();
});

test('tras el cambio cada jugador se reasigna a su nuevo equipo y el marcador cuadra', async () => {
  const { db, match, players } = await splitScenario();
  await db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]);

  // Rebalanceo: Ana se va a Claros y Diego a Oscuros
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B',2)`, [ADMIN, match, players.Ana]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A',2)`, [ADMIN, match, players.Diego]);

  // Goles del tramo 2
  await db.query(`select public.admin_set_goals($1,$2,$3,1,2)`, [ADMIN, match, players.Ana]);
  await db.query(`select public.admin_set_goals($1,$2,$3,1,2)`, [ADMIN, match, players.Diego]);

  const summary = await db.query(
    `select goals_a, goals_b, segments from public.match_summary where id = $1`,
    [match]
  );
  // Oscuros: 1 (Ana, tramo 1) + 1 (Diego, tramo 2) = 2
  // Claros:  2 (Carla, tramo 1) + 1 (Ana, tramo 2) = 3
  assert.deepEqual(summary.rows[0], { goals_a: 2, goals_b: 3, segments: 2 });

  const ana = await db.query(
    `select team, goals, gf, ga, teams, stints, wins, draws, losses, segment_results
       from public.player_match
      where match_id = $1 and player_id = $2`,
    [match, players.Ana]
  );
  assert.equal(ana.rows.length, 1, 'un jugador = una fila por partido');
  assert.equal(ana.rows[0].team, 'AB');
  assert.equal(ana.rows[0].goals, 2, 'los goles de los dos tramos se suman');
  assert.equal(ana.rows[0].gf, null, 'sin resultado único no se inventa un marcador');
  assert.equal(ana.rows[0].ga, null);
  assert.deepEqual(ana.rows[0].teams, ['A', 'B']);
  assert.equal(ana.rows[0].stints, 2);

  // El resultado va por tramo: perdió el 1º con los Oscuros (1-2) y empató el
  // 2º con los Claros (1-1, porque Diego también marcó para los Oscuros).
  const anaSegs = typeof ana.rows[0].segment_results === 'string'
    ? JSON.parse(ana.rows[0].segment_results)
    : ana.rows[0].segment_results;
  assert.deepEqual(anaSegs.map((r) => r.outcome), ['D', 'E']);
  assert.deepEqual(anaSegs.map((r) => r.team), ['A', 'B']);
  assert.deepEqual([anaSegs[0].gf, anaSegs[0].ga], [1, 2]);
  assert.deepEqual([anaSegs[1].gf, anaSegs[1].ga], [1, 1]);
  assert.equal(ana.rows[0].wins, 0);
  assert.equal(ana.rows[0].draws, 1);
  assert.equal(ana.rows[0].losses, 1);

  const bruno = await db.query(
    `select team, goals, gf, ga from public.player_match where match_id = $1 and player_id = $2`,
    [match, players.Bruno]
  );
  assert.deepEqual(bruno.rows[0], { team: 'A', goals: 0, gf: 2, ga: 3 });
  await db.close();
});

test('un partido con tramos cuenta como UN partido en las estadísticas', async () => {
  const { db, match, players } = await splitScenario();
  await db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B',2)`, [ADMIN, match, players.Ana]);
  await db.query(`select public.admin_set_goals($1,$2,$3,1,2)`, [ADMIN, match, players.Ana]);

  const stats = await db.query(
    `select played, goals, wins, draws, losses from public.player_stats where id = $1`,
    [players.Ana]
  );
  assert.deepEqual(stats.rows[0], { played: 1, goals: 2, wins: 0, draws: 0, losses: 0 });

  // Cerrado: cada tramo cuenta como un resultado. Ana perdió el 1º con los
  // Oscuros (1-2) y ganó el 2º con los Claros (1-0): un partido, una victoria
  // y una derrota. La nota y el MVP siguen siendo uno por partido.
  await db.query(`select public.admin_set_match_status($1,$2,'closed')`, [ADMIN, match]);
  const afterClose = await db.query(
    `select played, wins, draws, losses from public.player_stats where id = $1`,
    [players.Ana]
  );
  assert.deepEqual(afterClose.rows[0], { played: 1, wins: 1, draws: 0, losses: 1 });

  const bruno = await db.query(
    `select played, wins, losses from public.player_stats where id = $1`,
    [players.Bruno]
  );
  // Bruno siguió en los Oscuros los dos tramos: perdió los dos.
  assert.deepEqual(bruno.rows[0], { played: 1, wins: 0, losses: 2 }, 'perdió los dos tramos con el equipo A');
  await db.close();
});

test('cada tramo cuenta como resultado, pero la nota y el MVP son del partido', async () => {
  const { db, match, players } = await splitScenario();
  await db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B',2)`, [ADMIN, match, players.Ana]);
  await db.query(`select public.admin_set_goals($1,$2,$3,1,2)`, [ADMIN, match, players.Ana]);

  // Una sola nota por jugador y partido, aunque haya jugado dos tramos.
  await db.query(`select public.cast_vote($1,$2,$3,9::smallint)`, ['tok-Bruno', match, players.Ana]);
  const votes = await db.query(
    `select count(*)::int as n from public.votes where match_id = $1 and target_id = $2`,
    [match, players.Ana]
  );
  assert.equal(votes.rows[0].n, 1, 'solo hay una nota por partido');

  await db.query(`select public.admin_set_match_status($1,$2,'closed')`, [ADMIN, match]);

  const pm = await db.query(
    `select wins, draws, losses, gf, ga, segment_results from public.player_match
      where match_id = $1 and player_id = $2`,
    [match, players.Ana]
  );
  assert.equal(pm.rows[0].wins, 1);
  assert.equal(pm.rows[0].draws, 0);
  assert.equal(pm.rows[0].losses, 1);
  assert.equal(pm.rows[0].gf, null, 'sin resultado único en el partido');

  const segs = typeof pm.rows[0].segment_results === 'string'
    ? JSON.parse(pm.rows[0].segment_results)
    : pm.rows[0].segment_results;
  assert.deepEqual(segs.map((r) => r.outcome), ['D', 'V']);
  assert.deepEqual(segs.map((r) => r.team), ['A', 'B']);

  const mvps = await db.query(
    `select count(*)::int as n from public.mvp_matches where match_id = $1`,
    [match]
  );
  assert.equal(mvps.rows[0].n, 1, 'un solo MVP por partido');
  await db.close();
});

test('quien solo jugó el segundo tramo también vota y también recibe notas', async () => {
  const { db, match, players } = await splitScenario();
  const tarde = await addPlayer(db, 'Tarde');

  await db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A',2)`, [ADMIN, match, tarde]);

  // Ana le vota: Tarde jugó, aunque solo fuese el tramo 2.
  await db.query(`select public.cast_vote($1,$2,$3,7::smallint)`, ['tok-Ana', match, tarde]);

  const pm = await db.query(
    `select team, goals, avg_score, votes from public.player_match where match_id = $1 and player_id = $2`,
    [match, tarde]
  );
  assert.equal(pm.rows[0].team, 'A');
  assert.equal(pm.rows[0].goals, 0);
  assert.equal(pm.rows[0].avg_score, null);
  assert.equal(pm.rows[0].votes, 1);

  // Y Tarde puede votar a los demás.
  await db.query(`select public.cast_vote($1,$2,$3,6::smallint)`, ['tok-Tarde', match, players.Carla]);
  await db.close();
});

test('deshacer el último cambio de equipo deja el partido como estaba', async () => {
  const { db, match } = await splitScenario();
  await db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]);
  await db.query(`select public.admin_set_goals($1,$2,$3,5,2)`, [ADMIN, match, (await db.query(
    `select player_id from public.appearances where match_id=$1 and segment=2 limit 1`, [match]
  )).rows[0].player_id]);

  await db.query(`select public.admin_remove_segment($1,$2)`, [ADMIN, match]);

  const summary = await db.query(`select goals_a, goals_b, segments from public.match_summary where id=$1`, [match]);
  assert.deepEqual(summary.rows[0], { goals_a: 1, goals_b: 2, segments: 1 });
  await rejects(db.query(`select public.admin_remove_segment($1,$2)`, [ADMIN, match]), /no tiene cambios de equipo/);
  await db.close();
});

test('no se puede dividir un partido sin alineación ni pasarse de tramos', async () => {
  const db = await freshDb();
  const a = await addPlayer(db, 'Ana');
  const match = await createMatch(db);

  await rejects(db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]), /Primero asigna la alineación/);

  await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, match, a]);
  for (let i = 2; i <= 9; i += 1) {
    await db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]);
  }
  await rejects(db.query(`select public.admin_split_match($1,$2)`, [ADMIN, match]), /máximo de tramos/);
  await db.close();
});

test('las vistas siguen cerradas a anon (security_invoker)', async () => {
  const db = await freshDb();
  for (const view of ['match_summary', 'player_match', 'player_stats', 'mvp_matches', 'match_mvp']) {
    const res = await db.query(
      `select has_table_privilege('anon', $1, 'SELECT') as anon_select,
              coalesce((select option_value from pg_options_to_table(c.reloptions) where option_name = 'security_invoker'), 'false') as invoker
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = $1`,
      [view]
    );
    assert.equal(res.rows[0].anon_select, false, `${view} no debe ser legible por anon`);
    assert.equal(res.rows[0].invoker, 'true', `${view} debe ser security_invoker`);
  }
  await db.close();
});

test('las migraciones se pueden aplicar dos veces sin romper nada', async () => {
  const db = await freshDb();
  for (const file of MIGRATIONS) {
    await db.exec(await readFile(join(ROOT, file), 'utf8'));
  }
  await db.exec(await readFile(join(ROOT, MATCH_ARCHIVE), 'utf8'));
  const stats = await db.query(`select count(*)::int as n from public.player_stats`);
  assert.equal(stats.rows[0].n, 0);
  const views = await db.query(
    `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'v'
        and c.relname in ('match_summary','player_match','player_stats','mvp_matches','match_mvp')`
  );
  assert.equal(views.rows[0].n, 5);
  await db.close();
});

/* ------------------------------------------------------------------ */
/* 4. Desempate del MVP                                                */
/* ------------------------------------------------------------------ */

/**
 * Partido cerrado con empate en la mejor nota: Ana y Bruno acaban con 8,00.
 * Carla, Diego y Fran jugaron y pueden votar el desempate; Eva y el comodín no.
 */
async function tiedMatch() {
  const db = await freshDb();
  const players = {};
  for (const name of ['Ana', 'Bruno', 'Carla', 'Diego', 'Eva', 'Fran']) {
    players[name] = await addPlayer(db, name);
  }
  players.Comodin = await addPlayer(db, 'Comodin', { canVote: false });

  const match = await createMatch(db, { kickoff: new Date(Date.now() - 6 * 3600_000).toISOString() });

  for (const [name, team] of [
    ['Ana', 'A'],
    ['Carla', 'A'],
    ['Fran', 'A'],
    ['Bruno', 'B'],
    ['Diego', 'B'],
  ]) {
    await db.query(`select public.admin_set_lineup($1,$2,$3,$4)`, [ADMIN, match, players[name], team]);
  }

  // 8 a Ana y 8 a Bruno: empatados a 8,00 en la mejor nota.
  await db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Carla', match, players.Ana]);
  await db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Diego', match, players.Bruno]);

  await db.query(`select public.admin_set_match_status($1,$2,'closed')`, [ADMIN, match]);
  return { db, match, players };
}

async function mvpRow(db, match) {
  const res = await db.query(`select * from public.match_mvp where match_id = $1`, [match]);
  return res.rows[0] || null;
}

test('con dos jugadores empatados a nota no hay MVP: lo decide una votación', async () => {
  const { db, match, players } = await tiedMatch();
  const row = await mvpRow(db, match);

  assert.equal(row.tie, true);
  assert.equal(row.resolved, false);
  assert.equal(row.mvp_player_id, null);
  assert.equal(row.candidates, 2);
  assert.equal(Number(row.mvp_avg), 8);
  assert.equal(row.decided_by, null);
  assert.equal(row.tie_votes, 0);
  assert.equal(row.eligible, 5);
  assert.equal(row.candidate_key.split(',').length, 2);

  const stats = await db.query(`select mvps from public.player_stats where id = $1`, [players.Ana]);
  assert.equal(stats.rows[0].mvps, 0, 'un empate sin desempatar no regala el MVP');
  await db.close();
});

test('el desempate solo lo votan los que jugaron y tienen voto', async () => {
  const { db, match, players } = await tiedMatch();

  // Comodín y quien no jugó: fuera. Tampoco vale votar a quien no empata ni a uno mismo.
  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Comodin', match, players.Ana]),
    /comodines no votan/
  );
  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Eva', match, players.Ana]),
    /Solo votan quienes jugaron/
  );
  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Carla', match, players.Carla]),
    /no está en el desempate/
  );
  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Ana', match, players.Ana]),
    /votarte a ti mismo/
  );

  // Voto válido y bloqueo de repetir.
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Carla', match, players.Ana]);
  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Carla', match, players.Bruno]),
    /Ya has votado/
  );

  // Un solo voto no decide: hacen falta 3 de los 5 que pueden votar.
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Diego', match, players.Bruno]);
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Fran', match, players.Ana]);
  let row = await mvpRow(db, match);
  assert.equal(row.resolved, false, '2-1 con 5 votantes todavía no es mayoría');
  assert.equal(row.mvp_player_id, null);
  assert.equal(row.tie_votes, 3);

  // 2-2 sigue sin mayoría...
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Ana', match, players.Bruno]);
  row = await mvpRow(db, match);
  assert.equal(row.resolved, false);
  assert.equal(row.tie_votes, 4);

  // ...y el quinto voto (3-2) decide el MVP de Ana. Después ya no se puede votar.
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Bruno', match, players.Ana]);
  row = await mvpRow(db, match);
  assert.equal(row.resolved, true);
  assert.equal(row.decided_by, 'desempate');
  assert.equal(row.mvp_player_id, players.Ana);
  assert.equal(row.mvp_tie_votes, 3);
  assert.equal(row.tie_votes, 5);
  assert.equal(row.eligible, 5);

  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Bruno', match, players.Ana]),
    /ya está decidido/
  );

  const stats = await db.query(`select mvps from public.player_stats where id = $1`, [players.Ana]);
  assert.equal(stats.rows[0].mvps, 1);
  const bruno = await db.query(`select mvps from public.player_stats where id = $1`, [players.Bruno]);
  assert.equal(bruno.rows[0].mvps, 0);
  const winners = await db.query(`select player_id from public.mvp_matches where match_id = $1`, [match]);
  assert.equal(winners.rows[0].player_id, players.Ana);
  await db.close();
});

test('sin empate gana la mejor nota y el desempate no se puede votar', async () => {
  const db = await freshDb();
  const ana = await addPlayer(db, 'Ana');
  const bruno = await addPlayer(db, 'Bruno');
  const carla = await addPlayer(db, 'Carla');
  const match = await createMatch(db, { kickoff: new Date(Date.now() - 5 * 3600_000).toISOString() });

  for (const [id, team] of [
    [ana, 'A'],
    [bruno, 'B'],
    [carla, 'A'],
  ]) {
    await db.query(`select public.admin_set_lineup($1,$2,$3,$4)`, [ADMIN, match, id, team]);
  }
  await db.query(`select public.cast_vote($1,$2,$3,9::smallint)`, ['tok-Carla', match, ana]);
  await db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Ana', match, bruno]);
  await db.query(`select public.admin_set_match_status($1,$2,'closed')`, [ADMIN, match]);

  const row = await mvpRow(db, match);
  assert.equal(row.tie, false);
  assert.equal(row.resolved, true);
  assert.equal(row.decided_by, 'notas');
  assert.equal(row.mvp_player_id, ana);
  assert.equal(row.mvp_tie_votes, null);

  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Carla', match, ana]),
    /no tiene empate por el MVP/
  );
  await db.close();
});

test('el desempate solo se vota con el partido cerrado', async () => {
  const { db, match, players } = await tiedMatch();
  await db.query(`select public.admin_set_match_status($1,$2,'open')`, [ADMIN, match]);

  await rejects(
    db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Carla', match, players.Ana]),
    /partido cerrado/
  );
  await db.close();
});

test('si el empate cambia, los votos del desempate anterior no cuentan', async () => {
  const { db, match, players } = await tiedMatch();

  // Carla, Fran y Diego desempatan a favor de Ana (3 de 5).
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Carla', match, players.Ana]);
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Fran', match, players.Ana]);
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Diego', match, players.Ana]);
  let row = await mvpRow(db, match);
  assert.equal(row.mvp_player_id, players.Ana);

  // Se reabre para corregir el partido: ahora Carla también acaba con 8,00.
  await db.query(`select public.admin_set_allow_self_vote($1,true)`, [ADMIN]);
  await db.query(`select public.admin_set_match_status($1,$2,'open')`, [ADMIN, match]);
  await db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, ['tok-Carla', match, players.Carla]);
  await db.query(`select public.admin_set_match_status($1,$2,'closed')`, [ADMIN, match]);

  row = await mvpRow(db, match);
  assert.equal(row.candidates, 3);
  assert.equal(row.resolved, false);
  assert.equal(row.mvp_player_id, null);
  assert.equal(row.tie_votes, 0, 'los votos del empate viejo no cuentan');

  // Carla ya votó en la ronda anterior, pero esta es otra votación: puede votar otra vez.
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Carla', match, players.Bruno]);
  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Fran', match, players.Bruno]);
  row = await mvpRow(db, match);
  assert.equal(row.resolved, false, '2 de 5 no es mayoría');

  await db.query(`select public.cast_mvp_tie_vote($1,$2,$3)`, ['tok-Diego', match, players.Bruno]);
  row = await mvpRow(db, match);
  assert.equal(row.mvp_player_id, players.Bruno);
  assert.equal(row.decided_by, 'desempate');
  await db.close();
});

/* ------------------------------------------------------------------ */
/* 5. Elección de jugador: el último móvil gana y comodines ocultos    */
/* ------------------------------------------------------------------ */

const TOK_A = 'a'.repeat(64);
const TOK_B = 'b'.repeat(64);
const TOK_C = 'c'.repeat(64);

async function addFreePlayer(db, name) {
  const res = await db.query(`insert into public.players (name) values ($1) returning id`, [name]);
  return res.rows[0].id;
}

test('claim_player: el último móvil que elige se queda al jugador', async () => {
  const db = await freshDb();
  const ana = await addFreePlayer(db, 'Ana');

  await db.query(`select public.claim_player($1,$2,7)`, [TOK_A, ana]);

  // Otro móvil puede volver a cogerlo: el vínculo se mueve y conserva el dorsal.
  await db.query(`select public.claim_player($1,$2,null)`, [TOK_B, ana]);
  const row = await db.query(`select shirt_number, device_hash from public.players where id = $1`, [ana]);
  const expected = await db.query(`select encode(sha256(convert_to($1, 'UTF8')), 'hex') as h`, [TOK_B]);
  assert.equal(row.rows[0].shirt_number, 7, 'el dorsal no se pierde al cambiar de móvil');
  assert.equal(row.rows[0].device_hash, expected.rows[0].h);

  // El móvil anterior ya no entra como él.
  const me = await db.query(`select public.me($1) as viejo, public.me($2) as nuevo`, [TOK_A, TOK_B]);
  assert.equal(me.rows[0].viejo, null);
  assert.equal(me.rows[0].nuevo, ana);

  // El mismo móvil puede corregir su propio dorsal.
  await db.query(`select public.claim_player($1,$2,10)`, [TOK_B, ana]);
  const fixed = await db.query(`select shirt_number from public.players where id = $1`, [ana]);
  assert.equal(fixed.rows[0].shirt_number, 10);

  // Token inválido: fuera.
  await rejects(db.query(`select public.claim_player($1,$2,null)`, ['corto', ana]), /Token de dispositivo/);

  await db.close();
});

test('claim_player: un móvil solo entra como un jugador', async () => {
  const db = await freshDb();
  const ana = await addFreePlayer(db, 'Ana');
  const bruno = await addFreePlayer(db, 'Bruno');

  await db.query(`select public.claim_player($1,$2,7)`, [TOK_A, ana]);
  // El mismo móvil elige a otro: suelta al anterior en vez de acumular dos.
  await db.query(`select public.claim_player($1,$2,9)`, [TOK_A, bruno]);

  const rows = await db.query(`select id, device_hash from public.players`);
  const byId = new Map(rows.rows.map((r) => [r.id, r.device_hash]));
  assert.equal(byId.get(ana), null, 'Ana queda libre');
  assert.ok(byId.get(bruno), 'Bruno queda vinculado a este móvil');
  assert.equal((await db.query(`select public.me($1) as id`, [TOK_A])).rows[0].id, bruno);

  await db.close();
});

test('claim_player sin dorsal conserva el que ya tenía tras liberar el móvil', async () => {
  const db = await freshDb();
  const ana = await addFreePlayer(db, 'Ana');

  await db.query(`select public.claim_player($1,$2,7)`, [TOK_A, ana]);
  // El admin libera el móvil. En producción lo hace admin_release_player, que
  // solo pone device_hash = null (es anterior a estas migraciones): el dorsal
  // sigue reservado a su nombre.
  await db.query(`update public.players set device_hash = null where id = $1`, [ana]);

  // Al volver a vincular sin pasar dorsal, se conserva el 7.
  await db.query(`select public.claim_player($1,$2,null)`, [TOK_B, ana]);
  const row = await db.query(`select shirt_number, device_hash from public.players where id = $1`, [ana]);
  const expected = await db.query(`select encode(sha256(convert_to($1, 'UTF8')), 'hex') as h`, [TOK_B]);
  assert.equal(row.rows[0].shirt_number, 7, 'no se pierde el dorsal al volver a vincular');
  assert.equal(row.rows[0].device_hash, expected.rows[0].h);
  await db.close();
});

test('ajustes de elección: bloqueo apagado y comodines ocultos', async () => {
  const db = await freshDb();

  let res = await db.query(`select lock_claimed, wildcards_pickable from public.settings where id = 1`);
  assert.equal(res.rows[0].lock_claimed, false, 'el bloqueo queda apagado por compatibilidad');
  assert.equal(res.rows[0].wildcards_pickable, false);

  await rejects(db.query(`select public.admin_set_wildcards_pickable($1,true)`, ['mala']), /Contrase\u00f1a de admin/);

  await db.query(`select public.admin_set_wildcards_pickable($1,true)`, [ADMIN]);

  res = await db.query(`select lock_claimed, wildcards_pickable from public.settings where id = 1`);
  assert.equal(res.rows[0].lock_claimed, false);
  assert.equal(res.rows[0].wildcards_pickable, true);

  // Una pestaña con el JS anterior puede llamar al interruptor retirado, pero
  // ya no vuelve a esconder a los jugadores vinculados.
  await db.query(`select public.admin_set_lock_claimed($1,true)`, [ADMIN]);
  res = await db.query(`select lock_claimed from public.settings where id = 1`);
  assert.equal(res.rows[0].lock_claimed, false);

  await db.close();
});

test('me reconoce al móvil con la huella nueva y con la antigua', async () => {
  const db = await freshDb();
  const ana = await addFreePlayer(db, 'Ana');
  const bruno = await addFreePlayer(db, 'Bruno');
  const carla = await addFreePlayer(db, 'Carla');

  // Móvil vinculado antes de la 04: huella sha256 (la que usaba private.hash_token).
  await db.query(
    `update public.players set device_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex') where id = $2`,
    [TOK_A, ana]
  );
  // Móvil vinculado con la 04: huella md5, la que dejó a los jugadores sin reconocer.
  await db.query(`update public.players set device_hash = md5($1) where id = $2`, [TOK_C, carla]);
  // Alta nueva con claim_player: debe guardar la huella canónica (sha256).
  await db.query(`select public.claim_player($1,$2,9)`, [TOK_B, bruno]);

  const ids = await db.query(
    `select public.me($1) as sha, public.me($2) as md5, public.me($3) as nadie`,
    [TOK_A, TOK_C, 'd'.repeat(64)]
  );
  assert.deepEqual(ids.rows[0], { sha: ana, md5: carla, nadie: null });

  const stored = await db.query(`select device_hash from public.players where id = $1`, [bruno]);
  assert.equal(stored.rows[0].device_hash.length, 64, 'las altas nuevas guardan sha256');

  // El mismo móvil puede corregir su dorsal aunque su huella sea la antigua.
  await db.query(`select public.claim_player($1,$2,10)`, [TOK_C, carla]);

  // Y vota: cast_vote resuelve la identidad con public.me.
  const match = await createMatch(db, { kickoff: new Date(Date.now() - 2 * 3600_000).toISOString() });
  await db.query(`select public.admin_set_lineup($1,$2,$3,'A')`, [ADMIN, match, carla]);
  await db.query(`select public.admin_set_lineup($1,$2,$3,'B')`, [ADMIN, match, bruno]);
  await db.query(`select public.cast_vote($1,$2,$3,8::smallint)`, [TOK_B, match, carla]);

  const voter = await db.query(`select voter_id from public.votes where match_id = $1`, [match]);
  assert.equal(voter.rows[0].voter_id, bruno);
  await db.close();
});

test('la votación abierta muestra quién votó y el recuento, con todas las notas ocultas', async () => {
  const { db, match, players } = await splitScenario();
  try {
    await db.query('select public.cast_vote($1,$2,$3,8::smallint)', ['tok-Ana', match, players.Bruno]);

    const readAsMember = (sql, params = [match]) => db.transaction(async (tx) => {
      await tx.exec('set local role authenticated');
      return (await tx.query(sql, params)).rows;
    });

    assert.deepEqual(await readAsMember(
      'select voter_id, target_id, score from public.match_votes where match_id = $1'
    ), [{ voter_id: players.Ana, target_id: players.Bruno, score: null }]);
    assert.deepEqual(await readAsMember('select score from public.votes where match_id = $1'), []);
    assert.deepEqual(await readAsMember(
      'select votes_count from public.match_summary where id = $1'
    ), [{ votes_count: 1 }]);
    assert.deepEqual(await readAsMember(
      'select avg_score, votes from public.player_match where match_id = $1 and player_id = $2',
      [match, players.Bruno]
    ), [{ avg_score: null, votes: 1 }]);
    assert.deepEqual(await readAsMember(
      'select avg_rating from public.player_stats where id = $1', [players.Bruno]
    ), [{ avg_rating: null }]);
    assert.deepEqual(await readAsMember('select match_id from public.vote_activity where match_id = $1'), [{ match_id: match }]);

    await db.query("select public.admin_set_match_status($1,$2,'closed')", [ADMIN, match]);
    assert.deepEqual(await readAsMember('select score from public.match_votes where match_id = $1'), [{ score: 8 }]);
    assert.deepEqual(await readAsMember('select score from public.votes where match_id = $1'), [{ score: 8 }]);
    await db.query("select public.admin_set_match_status($1,$2,'open')", [ADMIN, match]);
    assert.deepEqual(await readAsMember('select score from public.match_votes where match_id = $1'), [{ score: null }]);
  } finally {
    await db.close();
  }
});

test('la papelera exige confirmación y recupera el partido con todos sus datos', async () => {
  const { db, match, players } = await splitScenario();
  try {
    await db.query('select public.admin_set_goals($1,$2,$3,3)', [ADMIN, match, players.Ana]);
    await db.query('select public.cast_vote($1,$2,$3,9::smallint)', ['tok-Ana', match, players.Bruno]);
    await db.query("select public.admin_set_match_status($1,$2,'closed')", [ADMIN, match]);
    await db.query(
      "insert into public.mvp_tie_votes (match_id, voter_id, target_id, candidate_key) values ($1,$2,$3,'empate')",
      [match, players.Ana, players.Bruno]
    );
    await db.query("insert into public.match_chronicles values ($1,'Crónica','Intro','[]')", [match]);

    const snapshot = () => db.query(`
      select
        (select to_jsonb(m) from public.matches m where id = $1) as match,
        (select jsonb_agg(a order by a.segment, a.player_id) from public.appearances a where match_id = $1) as lineup,
        (select jsonb_agg(v) from public.votes v where match_id = $1) as votes,
        (select jsonb_agg(v) from public.mvp_tie_votes v where match_id = $1) as ties,
        (select jsonb_agg(c) from public.match_chronicles c where match_id = $1) as chronicles
    `, [match]);
    const original = (await snapshot()).rows[0];

    await rejects(db.query('select public.admin_delete_match($1,$2)', [ADMIN, match]), /Actualiza/);
    await rejects(db.query('select public.admin_archive_match($1,$2,$3)', [ADMIN, match, '']), /Escribe BORRAR/);
    await assert.rejects(db.query("select public.admin_archive_match($1,$2,'BORRAR')", ['incorrecta', match]));
    assert.deepEqual((await snapshot()).rows[0], original);

    await db.query("select public.admin_archive_match($1,$2,'BORRAR')", [ADMIN, match]);
    assert.deepEqual((await snapshot()).rows[0], { match: null, lineup: null, votes: null, ties: null, chronicles: null });
    await assert.rejects(db.query('select * from public.admin_list_deleted_matches($1)', ['incorrecta']));
    const { rows: [copy] } = await db.query('select * from public.admin_list_deleted_matches($1)', [ADMIN]);
    assert.equal(copy.restored_at, null);
    assert.equal(copy.votes_count, 1);
    assert.equal(copy.goals_a, 3);

    await db.query('select public.admin_restore_match($1,$2)', [ADMIN, copy.archive_id]);
    assert.deepEqual((await snapshot()).rows[0], original);
    await rejects(db.query('select public.admin_restore_match($1,$2)', [ADMIN, copy.archive_id]), /ya se restauró/);

    await db.query("select public.admin_archive_match($1,$2,'BORRAR')", [ADMIN, match]);
    const { rows: history } = await db.query('select * from public.admin_list_deleted_matches($1)', [ADMIN]);
    assert.equal(history.length, 2);
    assert.ok(history.find((row) => row.archive_id === copy.archive_id).restored_at);
    assert.ok(history.find((row) => row.archive_id !== copy.archive_id && !row.restored_at));
  } finally {
    await db.close();
  }
});

test('un gol en propia suma al rival y no a los goles del jugador', async () => {
  const { db, match, players } = await splitScenario();
  try {
    await db.query('select public.admin_set_goals($1,$2,$3,2)', [ADMIN, match, players.Ana]);
    await db.query('select public.admin_set_own_goals($1,$2,$3,1)', [ADMIN, match, players.Ana]);
    await db.query("select public.admin_set_match_status($1,$2,'closed')", [ADMIN, match]);
    const { rows: [summary] } = await db.query('select goals_a, goals_b from public.match_summary where id = $1', [match]);
    const { rows: [ana] } = await db.query(
      'select team, goals, own_goals, gf, ga from public.player_match where match_id = $1 and player_id = $2',
      [match, players.Ana]
    );
    const mine = ana.team === 'A' ? [summary.goals_a, summary.goals_b] : [summary.goals_b, summary.goals_a];
    assert.deepEqual(mine, [2, 3]);
    assert.deepEqual([ana.goals, ana.own_goals, ana.gf, ana.ga], [2, 1, 2, 3]);
    const { rows: [stats] } = await db.query('select goals, own_goals from public.player_stats where id = $1', [players.Ana]);
    assert.deepEqual(stats, { goals: 2, own_goals: 1 });
  } finally {
    await db.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. Valor de mercado (migración 14)                                  */
/* ------------------------------------------------------------------ */

test('votación inicial de mercado: rango 5-200, sin autovoto, sin comodines y media recortada', async () => {
  const db = await freshDb();
  const names = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'Target'];
  const ids = {};
  for (const n of names) ids[n] = await addPlayer(db, n);
  const comodin = await addPlayer(db, 'Comodin', { canVote: false });

  await rejects(
    db.query(`select public.cast_market_seed_vote($1,$2,50)`, ['tok-P1', ids.Target]),
    /cerrada/
  );

  await db.query(`select public.admin_set_market_settings($1,true,true,true,null,false)`, [ADMIN]);

  await rejects(
    db.query(`select public.cast_market_seed_vote($1,$2,4)`, ['tok-P1', ids.Target]),
    /5 y 200/
  );
  await rejects(
    db.query(`select public.cast_market_seed_vote($1,$2,201)`, ['tok-P1', ids.Target]),
    /5 y 200/
  );
  await rejects(
    db.query(`select public.cast_market_seed_vote($1,$2,80)`, ['tok-Target', ids.Target]),
    /ti mismo/
  );
  await rejects(
    db.query(`select public.cast_market_seed_vote($1,$2,80)`, ['tok-Comodin', ids.Target]),
    /comodines/
  );
  await rejects(
    db.query(`select public.cast_market_seed_vote($1,$2,80)`, ['tok-P1', comodin]),
    /comodines/
  );

  // 5 votos normales (~80M) + 1 troll (200M) -> recortada quita extremos y clava 80M
  for (const [n, val] of [['P1', 78], ['P2', 80], ['P3', 82], ['P4', 80], ['P5', 5], ['P6', 200]]) {
    await db.query(`select public.cast_market_seed_vote($1,$2,$3)`, [`tok-${n}`, ids.Target, val]);
  }
  // Editar voto permitido mientras la votación está abierta
  await db.query(`select public.cast_market_seed_vote($1,$2,80)`, ['tok-P1', ids.Target]);

  const locked = await db.query(`select public.admin_lock_market_seeds($1,false)`, [ADMIN]);
  assert.equal(locked.rows[0].admin_lock_market_seeds, 1);

  const targetRow = await db.query(
    `select base_value_m, base_value_locked from public.players where id = $1`,
    [ids.Target]
  );
  assert.equal(Number(targetRow.rows[0].base_value_m), 80.5);
  assert.equal(targetRow.rows[0].base_value_locked, true);

  const settingsRow = await db.query(
    `select market_enabled, market_voting_open, market_start_after from public.settings where id = 1`
  );
  assert.equal(settingsRow.rows[0].market_enabled, true);
  assert.equal(settingsRow.rows[0].market_voting_open, false);
  assert.ok(settingsRow.rows[0].market_start_after != null);

  await db.close();
});
