import {
  state,
  esc,
  pad2,
  num,
  plural,
  rating,
  rating2,
  ratingTone,
  rateBadge,
  moneyM,
  marketDeltaBadge,
  dateParts,
  longDate,
  shortDate,
  photoBlock,
  avatar,
  teamName,
  teamTag,
  outcomeText,
  sheet,
  toast,
  errorMessage,
  href,
  kickoffDate,
  msUntilVotesOpen,
  votesOpen,
  voteOpensLabel,
  voteOpensDate,
} from './core.js';
import {
  hasMatchResult,
  MARKET_MIN,
  MARKET_MAX,
  MARKET_QUICK_PICKS,
  parseMarketInput,
  aggregateSeedVotes,
  teamMarketTotals,
} from './rules.js';
import { matchChronicle } from './chronicles.js';
import {
  sortedBy,
  rawValue,
  lastClosedMatch,
  nextMatch,
  matchDetail,
  playerHistory,
  playerById,
  castVote,
  castMvpTieVote,
  castMarketSeedVote,
  loadCore,
} from './data.js?v=papelera';

/* ------------------------------------------------------------------ */
/* Piezas compartidas                                                  */
/* ------------------------------------------------------------------ */

function pageTitle(title, lede = '') {
  return `<header class="pagehead">
    <h1 class="title">${title}</h1>
    ${lede ? `<p class="lede">${esc(lede)}</p>` : ''}
  </header>`;
}

function section(title, extra = '') {
  return `<div class="sec"><h2 class="sec__title">${esc(title)}</h2>${extra}</div>`;
}

function scoreBoard(match) {
  if (!hasMatchResult(match) || msUntilVotesOpen(match)) return '';
  return `<div class="score__board">
    <div class="score__side">${teamTag('A')}<b class="score__n">${num(match.goals_a, 0)}</b></div>
    <div class="score__side">${teamTag('B')}<b class="score__n">${num(match.goals_b, 0)}</b></div>
  </div>`;
}

const BALL = `<svg class="ball" viewBox="0 0 24 24" aria-hidden="true">
  <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2"/>
  <path fill="currentColor" d="M12 7.5l4.3 3.1-1.6 5h-5.4l-1.6-5z"/>
  <path fill="none" stroke="currentColor" stroke-width="1.6" d="M12 7.5V2.5M16.3 10.6l4.8-1.6M14.7 15.6l3 4M9.3 15.6l-3 4M7.7 10.6L2.9 9"/>
</svg>`;

/** Goleadores bajo el marcador: un balón por gol. El gol en propia sale en el equipo que lo recibe a favor. */
function scorersBlock(detail) {
  if (!hasMatchResult(detail.summary) || msUntilVotesOpen(detail.summary)) return '';
  const column = (team) => {
    const tally = (row, key, side) =>
      row.stints.filter((s) => s.team === side).reduce((n, s) => n + (s[key] || 0), 0);
    const rival = team === 'A' ? 'B' : 'A';
    const scored = detail.lineup
      .map((row) => ({ name: row.player.name, n: tally(row, 'goals', team), own: false }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'es'));
    const gifted = detail.lineup
      .map((row) => ({ name: row.player.name, n: tally(row, 'own_goals', rival), own: true }))
      .filter((x) => x.n > 0);
    return `<ul class="scorers__team" aria-label="${esc(`Goles de ${teamName(team)}`)}">${[...scored, ...gifted]
      .map(
        (x) => `<li class="scorers__row${x.own ? ' scorers__row--own' : ''}">
          <span class="scorers__name">${esc(x.name)}${x.own ? ' <small>en propia</small>' : ''}</span>
          <span class="scorers__balls" role="img" aria-label="${esc(plural(x.n, 'gol', 'goles'))}">${BALL.repeat(x.n)}</span>
        </li>`
      )
      .join('')}</ul>`;
  };
  return `<div class="scorers">${column('A')}${column('B')}</div>`;
}

const celebratedMatches = new Set();

function mvpResult(matchId, score) {
  return `<span class="mvp__result">
    ${rateBadge(score, 'rate--ink')}
    <picture data-mvp-reaction="${esc(matchId)}">
      <img class="duende--badge" src="assets/img/duende.png" width="36" height="36" alt="">
    </picture>
  </span>`;
}

function celebrateMvp(root) {
  const picture = root.querySelector('[data-mvp-reaction]');
  const matchId = picture?.dataset.mvpReaction;
  const motion = '(prefers-reduced-motion: no-preference)';
  if (!matchId || celebratedMatches.has(matchId) || !motionEnabled()) return;

  celebratedMatches.add(matchId);
  const animation = document.createElement('source');
  animation.media = motion;
  animation.type = 'image/webp';
  animation.srcset = 'assets/img/duende-carcajada.webp';
  picture.prepend(animation);
}

function motionEnabled() {
  return window.matchMedia('(prefers-reduced-motion: no-preference)').matches;
}

const shownResults = new Map();
const shownVoting = new Set();

function showVotingOpened(root, match) {
  const target = root.querySelector('[data-voting-open]');
  if (!target || shownVoting.has(match.id)) return;
  shownVoting.add(match.id);
  if (motionEnabled()) target.classList.add('is-voting-new');
}

function empty(title, text) {
  return `<section class="void">
    <h2 class="void__title">${esc(title)}</h2>
    <p class="void__text">${esc(text)}</p>
  </section>`;
}

function voteBadge(score, extra = '') {
  return `<span class="rate rate--${ratingTone(score)} ${extra}">${score}</span>`;
}

function dorsal(p) {
  return p?.shirt_number ? `#${pad2(p.shirt_number)}` : '';
}

function pill(text, tone = '') {
  return `<span class="pill ${tone ? `pill--${tone}` : ''}">${esc(text)}</span>`;
}

/* ------------------------------------------------------------------ */
/* Votación: reglas que se ven en pantalla (la base de datos las impone) */
/* ------------------------------------------------------------------ */

function voteStatus(detail, targetId) {
  const { summary, lineup, myVotes } = detail;
  const me = state.me;
  const mine = myVotes.get(targetId) ?? null;
  if (summary.status !== 'open') return { can: false, reason: 'closed', mine };
  if (!me) return { can: false, reason: 'nologin', mine };
  // La base lo impone igual: aquí solo se explica en pantalla.
  if (!votesOpen(summary)) return { can: false, reason: 'notyet', mine };
  const meP = playerById(me);
  if (meP?.can_vote === false) return { can: false, reason: 'wildcard', mine };
  if (!lineup.some((l) => l.player_id === me)) return { can: false, reason: 'notplayed', mine };
  if (me === targetId && !state.allowSelfVote) return { can: false, reason: 'self', mine };
  if (myVotes.has(targetId)) return { can: false, reason: 'done', mine };
  return { can: true, reason: 'ok', mine };
}

const REASONS = {
  nologin: 'Elige quién eres para poder votar.',
  wildcard: 'Los comodines juegan, pero no votan.',
  notplayed: 'Solo votan quienes jugaron este partido.',
  self: 'No puedes votarte a ti mismo.',
  done: 'Ya has votado a este jugador. Solo el admin puede corregir una nota.',
};

/** Motivo por el que no se puede votar. La ventana necesita la fecha del partido. */
function reasonText(reason, match) {
  if (reason === 'notyet') {
    return `La votación abre el ${voteOpensLabel(match)}: una hora después del inicio.`;
  }
  return REASONS[reason] || '';
}

/* ------------------------------------------------------------------ */
/* Desempate del MVP (empate en la nota)                               */
/* ------------------------------------------------------------------ */

/** Quién puede votar el desempate y por qué no, si no puede. La base lo impone igual. */
function tieEligibility(detail) {
  const tie = detail.tie;
  if (!tie || tie.resolved) return { can: false, reason: '' };
  const me = state.me;
  if (!me) return { can: false, reason: 'Elige quién eres para votar el desempate.' };
  if (playerById(me)?.can_vote === false) {
    return { can: false, reason: 'Los comodines juegan, pero no votan.' };
  }
  if (!detail.lineup.some((l) => l.player_id === me)) {
    return { can: false, reason: 'Solo votan quienes jugaron este partido.' };
  }
  if (tie.my_vote) {
    const who = playerById(tie.my_vote);
    return { can: false, reason: `Ya has votado: ${who?.name || 'tu voto'}.` };
  }
  return { can: true, reason: '' };
}

/**
 * Bloque del desempate: quiénes empataron, cuántos votos lleva cada uno y
 * quién puede votar. Si ya está resuelto, se enseña el resultado.
 */
function tieBlock(detail) {
  const { tie } = detail;
  if (!tie) return '';

  const ok = tieEligibility(detail);
  const me = state.me;
  const status = tie.resolved
    ? 'Resuelto'
    : tie.eligible
      ? `${tie.total} de ${tie.eligible} votos`
      : 'Votación abierta';

  const rows = tie.candidates
    .map((c) => {
      const self = Boolean(me) && c.player.id === me && !state.allowSelfVote;
      const mine = tie.my_vote === c.player.id;
      const winner = tie.winner_id === c.player.id;
      const disabled = tie.resolved || !ok.can || self;
      const tag = winner
        ? '<span class="pill pill--acid">MVP</span>'
        : mine
          ? '<span class="pill pill--acid">Tu voto</span>'
          : self
            ? '<span class="pill">No puedes votarte</span>'
            : '';

      return `<li><button class="lrow" type="button" data-tie="${esc(c.player.id)}"${disabled ? ' disabled' : ''}>
        ${avatar(c.player, 44)}
        <span class="lrow__who">
          <b class="lrow__name">${esc(c.player.name)}</b>
          <span class="lrow__sub">${esc(plural(c.votes, 'voto del desempate', 'votos del desempate'))}</span>
          ${tag}
        </span>
        <span class="lrow__end">${rateBadge(c.avg)}</span>
      </button></li>`;
    })
    .join('');

  return `${section('Desempate del MVP', `<span class="meta">${esc(status)}</span>`)}
    <div class="tie">
      <p class="hint">
        ${esc(plural(tie.candidates.length, 'jugador ha empatado', 'jugadores han empatado'))}
        a ${esc(rating2(tie.candidates[0].avg))} de nota. Lo decide una votación entre los jugadores
        del partido con voto: gana el que consiga la mayoría. Los comodines no votan.
      </p>
      <ul class="lineup">${rows}</ul>
      ${ok.reason ? `<p class="hint tie__note">${esc(ok.reason)}</p>` : ''}
      ${ok.can ? '<p class="hint">Solo se vota una vez. Toca a un jugador para confirmar tu voto.</p>' : ''}
    </div>`;
}

/** Hoja de confirmación del voto de desempate (no se puede cambiar después). */
function openTieSheet(detail, candidate, refresh) {
  const s = sheet({
    title: 'Desempate del MVP',
    subtitle: candidate.player.name,
    body: `<div class="vs">
      <div class="vs__sum">
        <span class="vs__avg">${rating2(candidate.avg)}</span>
        <span class="vs__txt">de media en el partido, ${esc(plural(candidate.notes, 'nota', 'notas'))}</span>
      </div>
      <p class="hint">Hay empate en la nota. Tu voto decide el MVP del partido y no se puede cambiar.</p>
    </div>`,
    actions: [
      { id: 'cancel', label: 'Cancelar', variant: 'btn--ghost', onClick: () => s.close() },
      {
        id: 'confirm',
        label: `Votar a ${candidate.player.name}`,
        variant: 'btn--acid',
        onClick: async () => {
          const btn = s.action('confirm');
          btn.disabled = true;
          btn.textContent = 'Guardando…';
          try {
            await castMvpTieVote(detail.summary.id, candidate.player.id);
            s.close();
            toast(`Voto guardado: ${candidate.player.name}`, 'vote');
            refresh();
          } catch (err) {
            toast(errorMessage(err), 'error');
            btn.disabled = false;
            btn.textContent = 'Confirmar voto';
          }
        },
      },
    ],
  });
}

/** Cuántos jugadores puede votar quien mira y cuántos lleva. null si no puede votar en este partido. */
function voteProgress(detail) {
  const { summary, lineup, myVotes } = detail;
  const me = state.me;
  if (summary.status !== 'open' || !me) return null;
  if (!votesOpen(summary)) return null;
  const meP = playerById(me);
  if (meP?.can_vote === false || !lineup.some((l) => l.player_id === me)) return null;
  const targets = lineup.filter((l) => l.player_id !== me || state.allowSelfVote);
  const done = targets.filter((l) => myVotes.has(l.player_id)).length;
  return { total: targets.length, done };
}

/* ------------------------------------------------------------------ */
/* Inicio                                                              */
/* ------------------------------------------------------------------ */

export async function home() {
  const last = lastClosedMatch();
  const next = nextMatch();
  const recent = state.matches.filter((m) => m.status === 'closed').slice(0, 4);

  const [lastResult, nextResult] = await Promise.allSettled([
    last ? matchDetail(last.id) : null,
    next && state.me ? matchDetail(next.id) : null,
  ]);
  const lastDetail = lastResult.value;
  const nextDetail = nextResult.value;
  const stale = lastResult.status === 'rejected' || nextResult.status === 'rejected';

  const progress = nextDetail ? voteProgress(nextDetail) : null;
  const best = sortedBy('rating').filter((p) => (p.stats?.played || 0) > 0 && p.stats.avg_rating != null).slice(0, 5);

  const waiting = next && !votesOpen(next);
  let todo = '';
  if (waiting) {
    todo = `<a class="todo todo--quiet" href="${href('partidos', next.id)}">
      <span class="todo__text">
        <b>${kickoffDate(next) > new Date() ? 'Próximo partido' : 'Votación pendiente'}</b>
        <span>Abre el ${esc(voteOpensLabel(next))}, una hora después del inicio</span>
      </span>
      <span class="btn btn--ghost btn--sm">Ver</span>
    </a>`;
  } else if (next && progress && progress.done < progress.total) {
    const left = progress.total - progress.done;
    todo = `<a class="todo" href="${href('partidos', next.id)}">
      <span class="todo__text">
        <b>${left === 1 ? 'Te falta 1 nota' : `Te faltan ${left} notas`}</b>
        <span>Partido del ${esc(shortDate(next.played_on))}</span>
      </span>
      <span class="btn btn--acid btn--sm" data-voting-open>Votar</span>
    </a>`;
  } else if (next) {
    todo = `<a class="todo todo--quiet" href="${href('partidos', next.id)}">
      <span class="todo__text">
        <b>Votación abierta</b>
        <span>${esc(shortDate(next.played_on))}${progress ? ', ya has votado a todos' : ''}</span>
      </span>
      <span class="btn btn--ghost btn--sm">Ver</span>
    </a>`;
  }

  const scorecard = last
    ? `<a class="score" href="${href('partidos', last.id)}">
        <div class="score__top">
          <span class="score__date">${esc(longDate(last.played_on))}</span>
          ${pill('Último partido')}
        </div>
        ${scoreBoard(last)}
        ${
          lastDetail?.mvp
            ? `<div class="mvp">
                ${avatar(lastDetail.mvp.player, 48)}
                <span class="mvp__text"><b>${esc(lastDetail.mvp.player.name)}</b><span>MVP del partido</span></span>
                ${mvpResult(last.id, lastDetail.mvp.score)}
              </div>`
            : !hasMatchResult(last) || msUntilVotesOpen(last) ? '' : `<p class="score__foot">${esc(outcomeText(last.goals_a, last.goals_b))}</p>`
        }
      </a>`
    : empty('Aún no hay partidos', 'Cuando el admin cierre el primero, aquí saldrá el resultado y el MVP.');

  const html = `<div class="view">
    ${pageTitle('Vestuario')}
    ${marketBanner()}
    ${todo}
    ${scorecard}

    <div class="home__lists">
      ${
        best.length
          ? `<section>${section('Mejores notas', `<a class="more" href="${href('ranking')}">Ver tabla</a>`)}
             <ol class="plist">
               ${best
                 .map(
                   (p, i) => `<li><a class="prow" href="${href('jugador', p.id)}">
                     <span class="prow__rank">${i + 1}</span>
                     ${avatar(p, 44)}
                     <span class="prow__who"><b class="prow__name">${esc(p.name)}</b>
                       <span class="prow__sub">${esc(plural(p.stats.played, 'partido', 'partidos'))}</span></span>
                     ${rateBadge(p.stats.avg_rating)}
                   </a></li>`
                 )
                 .join('')}
             </ol></section>`
          : ''
      }

      ${
        recent.length
          ? `<section>${section('Últimos resultados', `<a class="more" href="${href('partidos')}">Todos</a>`)}
             <ol class="mlist">${recent.map((m) => matchRow(m)).join('')}</ol></section>`
          : ''
      }
    </div>
  </div>`;

  return {
    html,
    stale,
    refreshAt: waiting ? voteOpensDate(next)?.getTime() : null,
    mount(root) {
      if (next) showVotingOpened(root, next);
      const board = root.querySelector('.score__board');
      if (last && board) {
        const result = `${last.goals_a}:${last.goals_b}`;
        if (shownResults.get(last.id) !== result) {
          shownResults.set(last.id, result);
          if (motionEnabled()) board.classList.add('is-result-new');
        }
      }
      celebrateMvp(root);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Ranking                                                             */
/* ------------------------------------------------------------------ */

const SORTS = [
  { key: 'goals', label: 'Goles', unit: 'goles', dir: 'desc' },
  { key: 'own_goals', label: 'En propia', unit: 'en propia', dir: 'desc' },
  { key: 'mvps', label: 'MVP', unit: 'MVP', dir: 'desc' },
  { key: 'wins', label: 'Victorias', unit: 'victorias', dir: 'desc' },
  { key: 'rating', label: 'Nota media', unit: 'de media', dir: 'desc' },
  { key: 'goals_per_match', label: 'Goles por partido', unit: 'goles por partido', dir: 'desc' },
  { key: 'value', label: 'Valor', unit: 'mercado', dir: 'desc', marketOnly: true },
];

function visibleSorts() {
  return SORTS.filter((s) => !s.marketOnly || state.marketEnabled);
}

function sortText(player, key) {
  const v = rawValue(player, key);
  if (v == null) return '–';
  if (key === 'value') return moneyM(v);
  if (key === 'rating' || key === 'goals_per_match') return v.toFixed(2).replace('.', ',');
  return String(v);
}

function boardHTML(key, dir) {
  const needsData = key === 'rating' || key === 'goals_per_match' || key === 'value';
  const rows = sortedBy(key, dir).filter((p) => {
    if (key === 'value') return p.can_vote !== false && p.market != null;
    return p.stats?.played > 0 && (!needsData || rawValue(p, key) != null);
  });
  if (!rows.length) {
    return empty(
      'Todavía no hay datos',
      key === 'value'
        ? 'Cuando se fijen los valores de salida, aquí saldrá el mercado.'
        : 'Aparecerán cuando haya partidos con resultado.'
    );
  }

  const unit = SORTS.find((s) => s.key === key)?.unit || '';
  const ranks = [];
  rows.forEach((p, i) => {
    const v = rawValue(p, key);
    ranks.push(i > 0 && v === rawValue(rows[i - 1], key) ? ranks[i - 1] : i + 1);
  });

  const first = rows[0];
  const showChamp = needsData ? rawValue(first, key) != null : rawValue(first, key) > 0;
  const rest = showChamp ? rows.slice(1) : rows;
  const restRanks = showChamp ? ranks.slice(1) : ranks;

  const champ = showChamp
    ? `<a class="champ" href="${href('jugador', first.id)}">
        ${avatar(first, 76)}
        <span class="champ__who">
          <span class="champ__tag">Líder</span>
          <b class="champ__name">${esc(first.name)}</b>
        </span>
        <span class="champ__val">${esc(sortText(first, key))}<small>${esc(unit)}</small></span>
      </a>`
    : '';

  return `${champ}
    <ol class="plist">
      ${rest
        .map(
          (p, i) => `<li><a class="prow" href="${href('jugador', p.id)}">
            <span class="prow__rank">${restRanks[i]}</span>
            ${avatar(p, 44)}
            <span class="prow__who"><b class="prow__name">${esc(p.name)}</b>
              <span class="prow__sub">${esc(plural(p.stats?.played ?? 0, 'partido', 'partidos'))}, ${esc(plural(p.stats?.wins ?? 0, 'victoria', 'victorias'))}</span></span>
            <span class="prow__val">${esc(sortText(p, key))}<small>${esc(unit)}</small></span>
          </a></li>`
        )
        .join('')}
    </ol>`;
}

export async function ranking() {
  const sorts = visibleSorts();
  const first = sorts[0];

  const html = `<div class="view">
    ${pageTitle('Tabla', 'Todo el histórico del vestuario.')}
    ${state.marketVotingOpen ? `<a class="todo todo--quiet" href="${href('mercado')}"><span class="todo__text"><b>Votación de valores abierta</b><span>Pon precio a tus compañeros (${MARKET_MIN}–${MARKET_MAX}M)</span></span><span class="btn btn--acid btn--sm">Votar</span></a>` : ''}
    <div class="seg" role="tablist" aria-label="Ordenar la tabla">
      ${sorts.map(
        (s, i) => `<button class="seg__btn${i === 0 ? ' is-on' : ''}" type="button" role="tab"
          aria-selected="${i === 0}" data-sort="${s.key}" data-dir="${s.dir}">${esc(s.label)}</button>`
      ).join('')}
    </div>
    <div id="boardSlot">${boardHTML(first.key, first.dir)}</div>
  </div>`;

  let previousOrder;
  let previousSort;
  const rows = (slot) => [...slot.querySelectorAll('a.champ, a.prow')];
  const snapshot = (slot) => new Map(rows(slot).map((row) => [
    row.getAttribute('href'), row.getBoundingClientRect().top,
  ]));
  const moveRows = (slot, previous) => {
    if (!previous || !motionEnabled()) return;
    for (const row of rows(slot)) {
      const top = previous.get(row.getAttribute('href'));
      const position = row.getBoundingClientRect();
      if (top == null || position.bottom <= 0 || position.top >= window.innerHeight) continue;
      const offset = Math.max(-160, Math.min(160, top - position.top));
      if (Math.abs(offset) < 1) continue;
      row.animate?.([{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }],
        { duration: 230, easing: 'ease-out' });
    }
  };

  return {
    html,
    beforePaint(root) {
      const slot = root.querySelector('#boardSlot');
      if (!slot) return;
      previousSort = root.querySelector('[data-sort].is-on')?.dataset.sort;
      if (motionEnabled()) previousOrder = snapshot(slot);
    },
    mount(root) {
      const slot = root.querySelector('#boardSlot');
      const buttons = [...root.querySelectorAll('[data-sort]')];
      const applySort = (btn) => {
        for (const button of buttons) {
          button.classList.toggle('is-on', button === btn);
          button.setAttribute('aria-selected', String(button === btn));
        }
        slot.innerHTML = boardHTML(btn.dataset.sort, btn.dataset.dir);
      };
      const active = buttons.find((btn) => btn.dataset.sort === previousSort);
      if (active && previousSort !== first.key) applySort(active);
      moveRows(slot, previousOrder);
      for (const btn of buttons) {
        btn.addEventListener('click', () => {
          if (btn.classList.contains('is-on')) return;
          const previous = motionEnabled() ? snapshot(slot) : null;
          applySort(btn);
          moveRows(slot, previous);
        });
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Partidos                                                            */
/* ------------------------------------------------------------------ */

function matchStatus(match, now) {
  if (match.status === 'closed') return 'Cerrado';
  if (votesOpen(match, now)) return 'Votación abierta';
  return kickoffDate(match) > now ? 'Próximo partido' : 'Votación pendiente';
}

function matchRow(m, status = 'Cerrado') {
  const d = dateParts(m.played_on);
  const isOpen = status === 'Votación abierta';
  const waiting = m.status === 'open' && !isOpen;
  return `<li>
    <a class="mrow" href="${href('partidos', m.id)}">
      <span class="mrow__date"><b>${esc(d.day)}</b><span>${esc(d.month)}</span></span>
      <span class="mrow__main">
        ${!hasMatchResult(m) || msUntilVotesOpen(m) ? '' : `<span class="mrow__score">${num(m.goals_a, 0)}<i aria-hidden="true"></i>${num(m.goals_b, 0)}</span>`}
        <span class="mrow__sub">${esc(waiting ? `Votación desde el ${voteOpensLabel(m)}` : isOpen ? 'Votación en marcha' : !hasMatchResult(m) || msUntilVotesOpen(m) ? '' : outcomeText(m.goals_a, m.goals_b))}</span>
      </span>
      ${pill(status, isOpen ? 'acid' : '')}
    </a>
  </li>`;
}

export async function matches() {
  const now = new Date();
  const groups = new Map([
    ['Próximo partido', []],
    ['Votación abierta', []],
    ['Votación pendiente', []],
    ['Cerrado', []],
  ]);
  for (const match of state.matches) groups.get(matchStatus(match, now)).push(match);
  groups.get('Próximo partido').sort((a, b) => kickoffDate(a) - kickoffDate(b));

  const html = `<div class="view">
    ${pageTitle('Partidos', state.matches.length ? plural(state.matches.length, 'partido registrado', 'partidos registrados') : '')}
    ${[...groups].filter(([, rows]) => rows.length).map(([status, rows]) => {
      const title = status === 'Cerrado' ? 'Cerrados'
        : status === 'Próximo partido' ? (rows.length === 1 ? status : 'Próximos partidos')
        : status;
      return `${section(title)}<ol class="mlist">${rows.map((m) => matchRow(m, status)).join('')}</ol>`;
    }).join('')}
    ${!state.matches.length ? empty('Todavía no hay partidos', 'El admin los crea desde la pestaña Admin.') : ''}
  </div>`;

  return { html, mount() {} };
}

/* ------------------------------------------------------------------ */
/* Detalle de partido                                                  */
/* ------------------------------------------------------------------ */

function teamBlock(code, rows, goals, detail) {
  const showScores = detail.summary.status === 'closed';
  const showGoals = hasMatchResult(detail.summary) && msUntilVotesOpen(detail.summary) === 0;
  const items = rows.length
    ? rows
        .map((row) => {
          const p = row.player;
          const st = voteStatus(detail, p.id);
          const votes = detail.votesByTarget.get(p.id) || [];
          const moves = row.switched
            ? row.stints.map((s) => `${s.segment}º ${teamName(s.team)}`).join(' · ')
            : '';
          return `<li><button class="lrow" type="button" data-player="${esc(p.id)}">
            ${avatar(p, 44)}
            <span class="lrow__who">
              <b class="lrow__name">${esc(p.name)}</b>
              <span class="lrow__sub">${esc([showGoals && row.goals ? plural(row.goals, 'gol', 'goles') : '', moves].filter(Boolean).join(' · '))}</span>
              ${showGoals && row.own_goals ? `<span class="lrow__sub lrow__own">${esc(plural(row.own_goals, 'gol', 'goles'))} en propia puerta</span>` : ''}
              ${st.can ? '<span class="pill pill--acid">Falta tu nota</span>' : detail.myVotes.has(p.id) ? `<span class="pill" data-vote-saved><span aria-hidden="true">✓</span> ${showScores && st.mine != null ? `Tu nota: ${st.mine}` : 'Ya has votado'}</span>` : ''}
            </span>
            <span class="lrow__end">
              ${showScores ? rateBadge(row.avg_score) : ''}
              <span class="lrow__n">${esc(votes.length ? plural(votes.length, 'voto', 'votos') : 'sin votos')}</span>
            </span>
          </button></li>`;
        })
        .join('')
    : '<li class="lrow__empty">Sin jugadores</li>';

  return `<div class="team">
    <div class="team__head">${teamTag(code)}${showGoals ? `<span class="team__goals">${esc(plural(goals ?? 0, 'gol', 'goles'))}</span>` : ''}</div>
    <ul class="lineup">${items}</ul>
  </div>`;
}

/**
 * Tramos de un partido con cambio de equipo: quién jugaba en cada lado
 * y cómo iba el marcador en ese tramo. Sin cambios no se enseña nada.
 */
function cutsBlock(detail) {
  if (!detail.segmentCount || detail.segmentCount < 2) return '';

  const names = (list) =>
    list.length ? list.map((p) => `${esc(p.name)}${p.goals ? ` (${p.goals})` : ''}${p.own_goals ? ` (${p.own_goals} en propia)` : ''}`).join(', ') : '—';

  return `${section(
    'Cambios de equipo',
    `<span class="meta">${esc(plural(detail.segmentCount - 1, 'cambio', 'cambios'))}</span>`
  )}
    <ol class="cuts">
      ${detail.segments
        .map(
          (seg) => `<li class="cut">
            <div class="cut__head">
              <span class="cut__n">${seg.segment === 1 ? 'Antes del cambio' : `Tramo ${seg.segment}`}</span>
              <span class="cut__out">${esc(outcomeText(seg.goals.a, seg.goals.b))}</span>
              <span class="cut__score">${seg.goals.a}<i aria-hidden="true"></i>${seg.goals.b}</span>
            </div>
            <p class="cut__row"><b>${esc(teamName('A'))}</b> ${names(seg.A)}</p>
            <p class="cut__row"><b>${esc(teamName('B'))}</b> ${names(seg.B)}</p>
          </li>`
        )
        .join('')}
    </ol>
    <p class="hint">Cada tramo cuenta como un resultado para quien lo jugó. La nota y el MVP son del partido.</p>`;
}

export async function matchView(id, showChronicle = false) {
  const detail = await matchDetail(id);

  if (!detail) {
    return {
      html: `<div class="view">
        <a class="back" href="${href('partidos')}">Partidos</a>
        ${empty('Partido no encontrado', 'Puede que se haya borrado.')}</div>`,
      mount() {},
    };
  }

  const { summary, lineup, mvp } = detail;
  const status = matchStatus(summary, new Date());
  const open = status === 'Votación abierta';
  const waiting = summary.status === 'open' && !open;
  const hasChronicleTab = summary.status === 'closed' && hasMatchResult(summary);
  const readingChronicle = hasChronicleTab && showChronicle;
  const chronicle = readingChronicle ? await matchChronicle(summary.id) : '';
  const prog = voteProgress(detail);
  const pct = prog && prog.total ? Math.round((prog.done / prog.total) * 100) : 0;

  const tabs = hasChronicleTab
    ? `<nav class="seg match-tabs" aria-label="Ficha del partido">
        <a class="seg__btn${readingChronicle ? '' : ' is-on'}" href="${href('partidos', summary.id)}"${readingChronicle ? '' : ' aria-current="page"'}>Resumen</a>
        <a class="seg__btn${readingChronicle ? ' is-on' : ''}" href="${href('cronica', summary.id)}"${readingChronicle ? ' aria-current="page"' : ''}>Crónica</a>
      </nav>`
    : '';

  const html = `<div class="view">
    <a class="back" href="${href('partidos')}">Partidos</a>

    <section class="score score--static">
      <div class="score__top">
        <span class="score__date">${esc(longDate(summary.played_on))}</span>
        ${open ? '<span class="pill pill--acid" data-voting-open>Votación abierta</span>' : pill(status)}
      </div>
      ${scoreBoard(summary)}
      ${scorersBlock(detail)}
      ${
        mvp
          ? `<a class="mvp" href="${href('jugador', mvp.player.id)}">
              ${avatar(mvp.player, 48)}
              <span class="mvp__text"><b>${esc(mvp.player.name)}</b><span>${esc(
                mvp.decided_by === 'desempate' ? 'MVP del partido · desempate' : 'MVP del partido'
              )}</span></span>
              ${mvpResult(summary.id, mvp.score)}
            </a>`
          : ''
      }
    </section>
    ${tabs}
    ${readingChronicle ? chronicle : `
    ${
      waiting
        ? `<p class="notice">La votación abre el ${esc(voteOpensLabel(summary))}. Hasta entonces no se puede votar; los equipos sí se pueden tocar.</p>`
        : ''
    }

    ${tieBlock(detail)}

    ${
      prog
        ? `<section class="prog" aria-label="Tus votos">
            <div class="prog__row">
              <b>${prog.done === prog.total ? 'Ya has votado a todos' : `Has votado a ${prog.done} de ${prog.total}`}</b>
              <span>${pct}%</span>
            </div>
            <div class="prog__bar"><i style="--p:${Math.max(0, Math.min(100, Number(pct) || 0)) / 100}"></i></div>
          </section>`
        : ''
    }

    ${
      lineup.length
        ? `${marketBalanceStrip(lineup)}
           <p class="hint hint--tap">Toca a un jugador para ${open ? 'votarle y ' : ''}ver qué nota le ha puesto cada uno.</p>
           <div class="teams">
             ${teamBlock('A', lineup.filter((l) => l.startTeam === 'A'), summary.goals_a, detail)}
             ${teamBlock('B', lineup.filter((l) => l.startTeam === 'B'), summary.goals_b, detail)}
           </div>
           ${
             detail.segmentCount > 1
               ? '<p class="hint">El marcador suma todos los tramos; cada tramo cuenta como un resultado distinto para quien lo jugó.</p>'
               : ''
           }
           ${!hasMatchResult(summary) || msUntilVotesOpen(summary) ? '' : cutsBlock(detail)}`
        : empty('Sin alineación', 'El admin todavía no ha publicado quién juega este partido.')
    }`}
  </div>`;

  return {
    html,
    refreshAt: waiting ? voteOpensDate(summary)?.getTime() : null,
    mount(root) {
      showVotingOpened(root, summary);
      celebrateMvp(root);
      const currentView = root.firstElementChild;
      const refresh = async (votedPlayerId) => {
        try {
          await loadCore();
          const next = await matchView(id);
          if (!currentView?.isConnected) return;
          root.innerHTML = next.html;
          next.mount(root);
          if (!votedPlayerId || !motionEnabled()) return;
          const player = [...root.querySelectorAll('[data-player]')]
            .find((row) => row.dataset.player === votedPlayerId);
          player?.querySelector('[data-vote-saved]')?.classList.add('is-vote-new');
          const progress = root.querySelector('.prog__bar i');
          if (progress && prog) {
            progress.animate?.([
              { transform: `scaleX(${pct / 100})` },
              { transform: `scaleX(${progress.style.getPropertyValue('--p')})` },
            ], { duration: 260, easing: 'ease-out' });
          }
        } catch (err) {
          toast(errorMessage(err), 'error');
        }
      };

      root.querySelectorAll('[data-player]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const row = lineup.find((l) => l.player_id === btn.dataset.player);
          if (row) openPlayerSheet(detail, row, refresh);
        });
      });

      root.querySelectorAll('[data-tie]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const candidate = detail.tie?.candidates.find((c) => c.player.id === btn.dataset.tie);
          if (candidate) openTieSheet(detail, candidate, refresh);
        });
      });
    },
  };
}

/** Hoja de un jugador en un partido: nota para poner (si toca) y todas las notas recibidas. */
function openPlayerSheet(detail, row, refresh) {
  const p = row.player;
  const st = voteStatus(detail, p.id);
  const votes = detail.votesByTarget.get(p.id) || [];
  const me = state.me;

  const showScores = detail.summary.status === 'closed';
  const voteCount = plural(votes.length, 'voto recibido', 'votos recibidos');
  const summary = votes.length && showScores
    ? `<div class="vs__sum">
        <span class="vs__avg">${rating2(row.avg_score)}</span>
        <span class="vs__txt">${esc(voteCount)}</span>
      </div>`
    : `<p class="hint">${votes.length ? esc(voteCount) : 'Todavía nadie ha votado a este jugador.'}</p>
       ${showScores ? '' : '<p class="hint">Las notas se muestran al cerrar la votación.</p>'}`;

  const voteBlock = st.can
    ? `<div class="vs__block">
        <h3 class="vs__label">Tu nota para ${esc(p.name)}</h3>
        <div class="scale" role="radiogroup" aria-label="Nota del 1 al 10">
          ${Array.from({ length: 10 }, (_, i) => i + 1)
            .map((n) => `<button class="scale__btn" type="button" role="radio" aria-checked="false" data-score="${n}">${n}</button>`)
            .join('')}
        </div>
        <p class="hint">No se puede cambiar después. Si te equivocas, solo el admin puede corregirla.</p>
      </div>`
    : reasonText(st.reason, detail.summary)
    ? `<p class="vs__note">${esc(reasonText(st.reason, detail.summary))}</p>`
    : '';

  const voters = votes.length
    ? `<h3 class="vs__label">${showScores ? 'Quién le ha puesto qué' : 'Quién ha votado'}</h3>
       <ul class="voters">
         ${votes
           .map((v) => {
             const who = playerById(v.voter);
             const mine = v.voter === me;
             return `<li class="voters__row">
               ${avatar(who, 36)}
               <span class="voters__name">${esc(who?.name || 'Jugador')}${mine ? ' <i>(tú)</i>' : ''}</span>
               ${showScores && v.score != null ? voteBadge(v.score) : ''}
             </li>`;
           })
           .join('')}
       </ul>`
    : '';

  let chosen = null;
  const s = sheet({
    title: p.name,
    subtitle: `${teamName(row.team)}, ${plural(row.goals ?? 0, 'gol', 'goles')}${row.own_goals ? `, ${row.own_goals} en propia` : ''}`,
    body: `<div class="vs">${summary}${voteBlock}${voters}</div>`,
    actions: st.can
      ? [
          { id: 'cancel', label: 'Cancelar', variant: 'btn--ghost', onClick: () => s.close() },
          {
            id: 'confirm',
            label: 'Elige una nota',
            variant: 'btn--acid',
            disabled: true,
            onClick: async () => {
              if (!chosen) return;
              const btn = s.action('confirm');
              btn.disabled = true;
              btn.textContent = 'Guardando…';
              try {
                await castVote(detail.summary.id, p.id, chosen);
                s.close();
                toast('Nota guardada', 'vote');
                refresh(p.id);
              } catch (err) {
                toast(errorMessage(err), 'error');
                btn.disabled = false;
                btn.textContent = `Confirmar un ${chosen}`;
              }
            },
          },
        ]
      : [{ id: 'close', label: 'Cerrar', variant: 'btn--ghost', onClick: () => s.close() }],
  });

  s.el.querySelector('.scale')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-score]');
    if (!btn) return;
    chosen = Number(btn.dataset.score);
    s.el.querySelectorAll('.scale__btn').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-checked', String(on));
    });
    const confirm = s.action('confirm');
    confirm.disabled = false;
    confirm.textContent = `Confirmar un ${chosen}`;
  });
}

/* ------------------------------------------------------------------ */
/* Perfil de jugador                                                   */
/* ------------------------------------------------------------------ */

function chartSVG(points) {
  const w = 600;
  const h = 200;
  const padX = 12;
  const padY = 16;
  const xs = (i) => padX + (i * (w - padX * 2)) / Math.max(points.length - 1, 1);
  const ys = (v) => h - padY - ((Math.min(10, Math.max(1, v)) - 1) / 9) * (h - padY * 2);

  const coords = points.map((v, i) => [xs(i), ys(v)]);
  const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${xs(points.length - 1).toFixed(1)},${h - padY} L${padX},${h - padY} Z`;
  const grid = [4, 6, 8].map((v) => `<line x1="${padX}" x2="${w - padX}" y1="${ys(v)}" y2="${ys(v)}" class="chart__grid"/>`).join('');

  return `<svg class="chart__svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Evolución de la nota partido a partido">
    ${grid}
    <path class="chart__area" d="${area}"/>
    <path class="chart__line" d="${line}"/>
    ${coords.map(([x, y]) => `<circle class="chart__dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5"/>`).join('')}
  </svg>`;
}

export async function playerView(id) {
  const p = playerById(id);

  if (!p) {
    return {
      html: `<div class="view">
        <a class="back" href="${href('plantilla')}">Plantilla</a>
        ${empty('Jugador no encontrado', 'Puede que se haya eliminado de la plantilla.')}</div>`,
      mount() {},
    };
  }

  const s = p.stats || {};
  const history = await playerHistory(p.id);
  const rated = history.filter((h) => h.avg_score != null).slice(0, 10).reverse();
  // Con cambios de equipo, cada tramo cuenta como un resultado distinto.
  const splitHistory = history.some(
    (h) => Array.isArray(h.segment_results) && h.segment_results.length > 1
  );

  const stat = (value, label) => `<div class="stat"><span class="stat__v">${value}</span><span class="stat__l">${esc(label)}</span></div>`;

  const html = `<div class="view">
    <a class="back" href="${href('plantilla')}">Plantilla</a>

    <header class="phero">
      <div class="phero__photo">${photoBlock(p)}</div>
      <div class="phero__id">
        <h1 class="phero__name">${esc(p.name)}</h1>
        <div class="phero__tags">
          ${p.shirt_number ? pill(`Dorsal ${pad2(p.shirt_number)}`) : ''}
          ${p.can_vote === false ? pill('Comodín') : ''}
          ${state.marketEnabled && p.market ? `<span class="pill pill--acid">${esc(moneyM(p.market.displayValue))}</span>` : ''}
          ${state.marketEnabled && p.market?.lastReason ? marketDeltaBadge(p.market.lastDelta) : ''}
        </div>
      </div>
    </header>

    ${state.marketEnabled && p.market ? playerMarketSection(p.market) : ''}

    <div class="stats">
      ${stat(num(s.played, 0), 'Partidos')}
      ${stat(num(s.wins, 0), 'Victorias')}
      ${stat(num(s.goals, 0), 'Goles')}
      ${stat(num(s.own_goals, 0), 'En propia')}
      ${stat(num(s.mvps, 0), 'MVP')}
      ${stat(rating2(s.avg_rating), 'Nota media')}
      ${stat(s.conceded_pm == null ? '–' : Number(s.conceded_pm).toFixed(2).replace('.', ','), 'Encajados por partido')}
    </div>

    ${
      splitHistory
        ? '<p class="hint">Con cambios de equipo, cada parte cuenta como un resultado (victoria, empate o derrota); la nota y el MVP son del partido.</p>'
        : ''
    }

    ${section('Evolución de la nota')}
    ${
      rated.length >= 2
        ? `<div class="chart">
            ${chartSVG(rated.map((r) => Number(r.avg_score)))}
            <div class="chart__axis"><span>${esc(shortDate(rated[0].played_on))}</span><span>${esc(shortDate(rated[rated.length - 1].played_on))}</span></div>
          </div>`
        : '<p class="hint">Hacen falta al menos dos partidos con notas para dibujar la evolución.</p>'
    }

    ${section('Últimos partidos')}
    ${
      history.length
        ? `<ol class="hlist">
            ${history
              .slice(0, 12)
              .map((h) => {
                const parts =
                  Array.isArray(h.segment_results) && h.segment_results.length
                    ? h.segment_results
                    : [{ segment: 1, team: h.team, gf: h.gf ?? 0, ga: h.ga ?? 0 }];
                const outcomeOf = (r) => (r.gf > r.ga ? 'V' : r.gf === r.ga ? 'E' : 'D');
                const outcomeLabel = { V: 'Victoria', E: 'Empate', D: 'Derrota' };
                const badges = parts
                  .map((r) => {
                    const o = outcomeOf(r);
                    return `<span class="hrow__res hrow__res--${o.toLowerCase()}" aria-label="${outcomeLabel[o]}">${o}</span>`;
                  })
                  .join('');
                const score =
                  parts.length > 1
                    ? `<b class="hrow__score hrow__score--parts">${parts
                        .map(
                          (r) => `<span class="hrow__part">${num(r.gf, 0)}<i aria-hidden="true"></i>${num(r.ga, 0)}</span>`
                        )
                        .join('<em aria-hidden="true">·</em>')}</b>`
                    : `<b class="hrow__score">${num(parts[0].gf, 0)}<i aria-hidden="true"></i>${num(parts[0].ga, 0)}</b>`;
                const own = h.own_goals ? `, ${h.own_goals} en propia` : '';
                const sub =
                  parts.length > 1
                    ? `${esc(shortDate(h.played_on))}, ${parts
                        .map((r) => `${r.segment}º ${teamName(r.team)}`)
                        .join(' · ')}, ${esc(plural(h.goals ?? 0, 'gol', 'goles'))}${own}`
                    : `${esc(shortDate(h.played_on))}, con los ${esc(teamName(parts[0].team))}, ${esc(plural(h.goals ?? 0, 'gol', 'goles'))}${own}`;
                return `<li><a class="hrow" href="${href('partidos', h.match_id)}">
                  <span class="hrow__resbox${parts.length > 1 ? ' hrow__resbox--multi' : ''}">${badges}</span>
                  <span class="hrow__main">
                    ${score}
                    <span class="hrow__sub">${sub}</span>
                  </span>
                  ${rateBadge(h.avg_score)}
                </a></li>`;
              })
              .join('')}
          </ol>`
        : '<p class="hint">Todavía no ha jugado ningún partido.</p>'
    }
  </div>`;

  return { html, mount() {} };
}

/* ------------------------------------------------------------------ */
/* Plantilla                                                           */
/* ------------------------------------------------------------------ */

export async function squad() {
  const players = [...state.players].filter((p) => p.active !== false);
  const inactive = state.players.filter((p) => p.active === false);

  const card = (p) => `<a class="scard" href="${href('jugador', p.id)}">
      <span class="scard__photo">${photoBlock(p)}${p.shirt_number ? `<span class="scard__num">${pad2(p.shirt_number)}</span>` : ''}</span>
      <b class="scard__name">${esc(p.name)}</b>
      <span class="scard__stat">${esc([
        state.marketEnabled && p.market ? moneyM(p.market.displayValue) : '',
        plural(p.stats?.goals ?? 0, 'gol', 'goles'),
        p.stats?.avg_rating != null ? `nota ${rating(p.stats.avg_rating)}` : '',
      ].filter(Boolean).join(' · '))}</span>
    </a>`;

  const html = `<div class="view">
    ${pageTitle('Plantilla', plural(players.length, 'jugador', 'jugadores'))}
    ${state.marketVotingOpen ? `<a class="todo todo--quiet" href="${href('mercado')}"><span class="todo__text"><b>Votación de valores abierta</b><span>Valora a tus compañeros entre €${MARKET_MIN}M y €${MARKET_MAX}M</span></span><span class="btn btn--acid btn--sm">Valorar</span></a>` : ''}
    ${players.length ? `<div class="squad">${players.map(card).join('')}</div>` : empty('Plantilla vacía', 'El admin añade a los jugadores desde Admin.')}
    ${
      inactive.length
        ? `${section('Fuera de la plantilla')}<div class="squad squad--dim">${inactive.map(card).join('')}</div>`
        : ''
    }
  </div>`;

  return { html, mount() {} };
}
function marketBanner() {
  if (!state.marketVotingOpen) return '';
  const me = state.me ? playerById(state.me) : null;
  if (!me || me.can_vote === false) {
    return `<a class="todo todo--quiet" href="${href('mercado')}">
      <span class="todo__text">
        <b>Votación de valores abierta</b>
        <span>${me ? 'Los comodines no votan en el mercado' : 'Elige quién eres para valorar a tus compañeros'}</span>
      </span>
      <span class="btn btn--ghost btn--sm">Ver</span>
    </a>`;
  }
  const targets = state.players.filter(
    (p) => p.active !== false && p.can_vote !== false && (p.id !== state.me || state.allowSelfVote)
  );
  const myCount = new Set(
    state.marketSeedVotes.filter((v) => v.voter_id === state.me).map((v) => v.target_id)
  ).size;
  const left = Math.max(0, targets.length - myCount);
  if (left > 0) {
    return `<a class="todo" href="${href('mercado')}">
      <span class="todo__text">
        <b>${left === 1 ? 'Te falta 1 valoración' : `Te faltan ${left} valoraciones`}</b>
        <span>Precio de salida entre €${MARKET_MIN}M y €${MARKET_MAX}M</span>
      </span>
      <span class="btn btn--acid btn--sm">Valorar</span>
    </a>`;
  }
  return `<a class="todo todo--quiet" href="${href('mercado')}">
    <span class="todo__text">
      <b>Mercado inicial completado</b>
      <span>Puedes editar tus valores mientras siga abierto</span>
    </span>
    <span class="btn btn--ghost btn--sm">Ver</span>
  </a>`;
}

function marketBalanceStrip(lineup) {
  if (!state.marketEnabled || !state.market?.byPlayer?.size) return '';
  const totals = teamMarketTotals(lineup, state.market.byPlayer);
  if (totals.countA === 0 && totals.countB === 0) return '';
  const diff = totals.A - totals.B;
  const totalSum = Math.max(1, totals.A + totals.B);
  const pctA = Math.round((totals.A / totalSum) * 100);
  const excluded = totals.excludedA + totals.excludedB;
  const balanceText =
    diff === 0
      ? 'Equilibrado al millón'
      : diff > 0
        ? `${teamName('A')} +€${diff}M`
        : `${teamName('B')} +€${Math.abs(diff)}M`;

  return `<section class="mbal" aria-label="Balance de valor de los equipos">
    <div class="mbal__head">
      <span><b>${teamName('A')}</b> ${moneyM(totals.A)}</span>
      <span class="mbal__diff">${esc(balanceText)}</span>
      <span>${moneyM(totals.B)} <b>${teamName('B')}</b></span>
    </div>
    <div class="mbal__bar" role="img" aria-label="${esc(`${teamName('A')} ${pctA}% frente a ${teamName('B')} ${100 - pctA}%`)}">
      <i style="width:${pctA}%"></i>
    </div>
    ${excluded ? `<p class="hint">Sin contar ${esc(plural(excluded, 'comodín', 'comodines'))} ni jugadores sin precio base.</p>` : ''}
  </section>`;
}

function marketChartSVG(baseValue, history) {
  const values = [baseValue, ...history.map((h) => Number(h.nextValue))];
  const w = 600;
  const h = 180;
  const padX = 12;
  const padY = 16;
  const minV = Math.max(MARKET_MIN, Math.floor((Math.min(...values) - 8) / 5) * 5);
  const maxV = Math.min(MARKET_MAX, Math.ceil((Math.max(...values) + 8) / 5) * 5);
  const span = Math.max(10, maxV - minV);
  const xs = (i) => padX + (i * (w - padX * 2)) / Math.max(values.length - 1, 1);
  const ys = (v) => h - padY - ((v - minV) / span) * (h - padY * 2);

  const coords = values.map((v, i) => [xs(i), ys(v)]);
  const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${xs(values.length - 1).toFixed(1)},${h - padY} L${padX},${h - padY} Z`;
  const midV = Math.round((minV + maxV) / 2);
  const grid = [minV, midV, maxV]
    .map((v) => `<line x1="${padX}" x2="${w - padX}" y1="${ys(v)}" y2="${ys(v)}" class="chart__grid"/>`)
    .join('');

  return `<svg class="chart__svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Evolución del valor de mercado">
    ${grid}
    <path class="chart__area" d="${area}"/>
    <path class="chart__line" d="${line}"/>
    ${coords.map(([x, y]) => `<circle class="chart__dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.5"/>`).join('')}
  </svg>
  <div class="chart__axis"><span>${moneyM(minV)}</span><span>${moneyM(maxV)}</span></div>`;
}

function formatPctTag(label, pct) {
  if (!pct) return '';
  const sign = pct > 0 ? '+' : '';
  const tone = pct > 0 ? 'up' : 'down';
  return `<span class="mtag mtag--${tone}">${esc(label)} ${sign}${Number(pct).toFixed(1).replace('.', ',')}%</span>`;
}

function playerMarketSection(m) {
  const last = m.history.length ? m.history[m.history.length - 1] : null;
  let breakdown = '';
  if (last?.reason === 'partido' && last.breakdown) {
    const b = last.breakdown;
    const tags = [
      formatPctTag(`Nota ${rating(last.score)} vs ${rating(last.expected)}`, b.rating),
      last.streakMult && Math.abs(last.streakMult - 1) >= 0.05
        ? `<span class="mtag">Racha ×${String(last.streakMult).replace('.', ',')}</span>`
        : '',
      formatPctTag('MVP', b.mvp),
      formatPctTag(plural(last.goals, 'gol', 'goles'), b.goals),
      formatPctTag('Resultado', b.result),
      formatPctTag('Ajuste liga', b.drag),
      b.capped ? '<span class="mtag">Tope partido</span>' : '',
    ].filter(Boolean);
    breakdown = `<div class="mtags">${tags.join('')}</div>`;
  } else if (last?.reason === 'inactividad') {
    breakdown = `<p class="hint">Bajó ${esc(moneyM(Math.abs(last.delta)))} por llevar ${esc(plural(last.missedStreak, 'partido', 'partidos'))} sin jugar.</p>`;
  }

  return `${section('Valor de mercado', `<span class="meta">Salida ${esc(moneyM(m.baseValue))}</span>`)}
    <div class="mcard">
      <div class="mcard__top">
        <b class="mcard__val">${esc(moneyM(m.displayValue))}</b>
        ${last ? marketDeltaBadge(last.delta) : '<span class="meta">Sin partidos aún</span>'}
      </div>
      ${breakdown}
      ${
        m.history.length >= 1
          ? `<div class="chart chart--market">
              ${marketChartSVG(m.baseValue, m.history)}
            </div>`
          : '<p class="hint">Cuando se cierre el próximo partido, aquí verás su evolución.</p>'
      }
    </div>`;
}

const MARKET_LINE_COLORS = ['#ccff3f', '#f2f3ee', '#7fd4ff', '#ffd166', '#ff8a6b'];

function marketSparklineSVG(market, width = 76, height = 28) {
  if (!market) return '';
  const values = [market.baseValue, ...market.history.map((h) => Number(h.nextValue))];
  if (values.length < 2) {
    return `<svg class="mspark mspark--flat" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">
      <line x1="2" y1="${height / 2}" x2="${width - 2}" y2="${height / 2}" />
    </svg>`;
  }
  const minV = Math.min(...values);
  const maxV = Math.max(...values);
  const span = Math.max(1, maxV - minV);
  const pad = 3;
  const xs = (i) => pad + (i * (width - pad * 2)) / (values.length - 1);
  const ys = (v) => height - pad - ((v - minV) / span) * (height - pad * 2);
  const d = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${xs(i).toFixed(1)},${ys(v).toFixed(1)}`).join(' ');
  const delta = values[values.length - 1] - values[0];
  const tone = delta > 0.05 ? 'up' : delta < -0.05 ? 'down' : 'flat';
  const lastX = xs(values.length - 1).toFixed(1);
  const lastY = ys(values[values.length - 1]).toFixed(1);

  return `<svg class="mspark mspark--${tone}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">
    <path d="${d}" />
    <circle cx="${lastX}" cy="${lastY}" r="2.6" />
  </svg>`;
}

function marketOverviewChart(eligible) {
  const withHist = eligible.filter((p) => p.market && p.market.history.length >= 1);
  if (!withHist.length) return '';

  // Cronología de partidos rastreados (orden de aparición)
  const matchIds = [];
  const seen = new Set();
  const labelByMatch = new Map();
  withHist.forEach((p) => {
    p.market.history.forEach((h) => {
      if (!seen.has(h.match_id)) {
        seen.add(h.match_id);
        matchIds.push(h.match_id);
        labelByMatch.set(h.match_id, shortDate(h.played_on));
      }
    });
  });

  // Top 5 por valor actual para una gráfica legible
  const featured = [...withHist]
    .sort((a, b) => b.market.value - a.market.value)
    .slice(0, 5);

  const series = featured.map((p, idx) => {
    const byMatch = new Map(p.market.history.map((h) => [h.match_id, Number(h.nextValue)]));
    let last = p.market.baseValue;
    const values = [last];
    matchIds.forEach((mid) => {
      if (byMatch.has(mid)) last = byMatch.get(mid);
      values.push(last);
    });
    return { id: p.id, name: p.name, values, color: MARKET_LINE_COLORS[idx % MARKET_LINE_COLORS.length] };
  });

  // Media del vestuario por jornada
  const avgSeries = [0, ...matchIds].map((_, step) => {
    let sum = 0;
    let count = 0;
    withHist.forEach((p) => {
      if (step === 0) {
        sum += p.market.baseValue;
      } else {
        const mid = matchIds[step - 1];
        const upto = p.market.history.filter((h) => matchIds.indexOf(h.match_id) <= step - 1);
        sum += upto.length ? Number(upto[upto.length - 1].nextValue) : p.market.baseValue;
      }
      count += 1;
    });
    return count ? sum / count : 0;
  });

  const allVals = [...series.flatMap((s) => s.values), ...avgSeries];
  const minV = Math.max(MARKET_MIN, Math.floor((Math.min(...allVals) - 8) / 5) * 5);
  const maxV = Math.min(MARKET_MAX, Math.ceil((Math.max(...allVals) + 8) / 5) * 5);
  const span = Math.max(10, maxV - minV);

  const W = 640;
  const H = 220;
  const padL = 46;
  const padR = 54;
  const padT = 16;
  const padB = 28;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const steps = matchIds.length;
  const xOf = (i) => padL + (i / Math.max(steps, 1)) * innerW;
  const yOf = (v) => padT + (1 - (v - minV) / span) * innerH;

  const gridLevels = [minV, Math.round((minV + maxV) / 2), maxV];
  const grid = gridLevels
    .map((v) => {
      const y = yOf(v).toFixed(1);
      return `<line x1="${padL}" x2="${padL + innerW}" y1="${y}" y2="${y}" class="chart__grid"/>
        <text x="${padL - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" class="mchart__axis">${moneyM(v)}</text>`;
    })
    .join('');

  const avgPath = avgSeries
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`)
    .join(' ');

  const endLabels = series.map((s) => ({
    id: s.id,
    color: s.color,
    label: moneyM(s.values[s.values.length - 1]),
    y: yOf(s.values[s.values.length - 1]) + 4,
  }));
  endLabels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < endLabels.length; i++) {
    if (endLabels[i].y - endLabels[i - 1].y < 13) endLabels[i].y = endLabels[i - 1].y + 13;
  }

  const lines = series
    .map((s) => {
      const d = s.values.map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
      const end = s.values[s.values.length - 1];
      const lbl = endLabels.find((l) => l.id === s.id);
      return `<g class="mchart__series" data-series="${esc(s.id)}">
        <path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
        <circle cx="${xOf(steps).toFixed(1)}" cy="${yOf(end).toFixed(1)}" r="3.6" fill="${s.color}"/>
        <text x="${(xOf(steps) + 8).toFixed(1)}" y="${lbl.y.toFixed(1)}" class="mchart__end" fill="${s.color}">${esc(lbl.label)}</text>
      </g>`;
    })
    .join('');

  const firstLbl = 'Salida';
  const lastLbl = labelByMatch.get(matchIds[matchIds.length - 1]) || `J${steps}`;
  const xLabels = `<text x="${padL}" y="${H - 6}" text-anchor="start" class="mchart__axis">${esc(firstLbl)}</text>
    <text x="${padL + innerW}" y="${H - 6}" text-anchor="end" class="mchart__axis">${esc(lastLbl)}</text>`;

  const chips = series
    .map(
      (s) => `<button class="mchart__leg" type="button" data-focus-series="${esc(s.id)}">
        <i style="background:${s.color}"></i><span>${esc(s.name)}</span>
      </button>`
    )
    .join('');

  return `<section class="mcard mcard--chart">
    <div class="mchart__head">
      <h2 class="mchart__title">Evolución del mercado</h2>
      <span class="meta">${esc(plural(steps, 'partido', 'partidos'))}</span>
    </div>
    <svg class="mchart__svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Evolución del valor de mercado de los jugadores más valiosos">
      ${grid}
      <path class="mchart__avg" d="${avgPath}" />
      ${lines}
      ${xLabels}
    </svg>
    <div class="mchart__legend">
      ${chips}
      <span class="mchart__leg mchart__leg--avg"><i class="mchart__dash"></i><span>Media vestuario</span></span>
    </div>
  </section>`;
}

function marketMoversPanel(eligible) {
  const movers = eligible.filter((p) => p.market && p.market.lastReason && Math.abs(p.market.lastDelta) >= 0.05);
  if (!movers.length) return '';

  const risers = [...movers].filter((p) => p.market.lastDelta > 0).sort((a, b) => b.market.lastDelta - a.market.lastDelta).slice(0, 3);
  const fallers = [...movers].filter((p) => p.market.lastDelta < 0).sort((a, b) => a.market.lastDelta - b.market.lastDelta).slice(0, 3);

  const renderList = (list, tone, emptyText) =>
    list.length
      ? `<ul class="mmove__list">${list
          .map(
            (p) => `<li><a class="mmove__row" href="${href('jugador', p.id)}">
              ${avatar(p, 38)}
              <span class="mmove__who">
                <b>${esc(p.name)}</b>
                <span>${esc(moneyM(p.market.displayValue))}</span>
              </span>
              ${marketSparklineSVG(p.market, 56, 22)}
              ${marketDeltaBadge(p.market.lastDelta)}
            </a></li>`
          )
          .join('')}</ul>`
      : `<p class="hint">${esc(emptyText)}</p>`;

  return `<div class="mmovers">
    <section class="mmove mmove--up">
      <div class="mmove__head"><h2>Mayores subidas</h2><span class="mmove__dot" aria-hidden="true"></span></div>
      ${renderList(risers, 'up', 'Nadie subió en la última jornada.')}
    </section>
    <section class="mmove mmove--down">
      <div class="mmove__head"><h2>Mayores bajadas</h2><span class="mmove__dot" aria-hidden="true"></span></div>
      ${renderList(fallers, 'down', 'Nadie bajó en la última jornada.')}
    </section>
  </div>`;
}

function marketParticipationChart(eligible, byTarget) {
  const totalVoters = Math.max(1, eligible.length - 1);
  const sorted = [...eligible].sort((a, b) => (byTarget.get(b.id)?.length || 0) - (byTarget.get(a.id)?.length || 0));

  return `<section class="mcard mcard--chart">
    <div class="mchart__head">
      <h2 class="mchart__title">Participación de la votación</h2>
      <span class="meta">máx. ${esc(totalVoters)} votos/jugador</span>
    </div>
    <ul class="mpart">
      ${sorted
        .map((p) => {
          const count = byTarget.get(p.id)?.length || 0;
          const pct = Math.min(100, Math.round((count / totalVoters) * 100));
          return `<li class="mpart__row">
            ${avatar(p, 28)}
            <span class="mpart__name">${esc(p.name)}</span>
            <span class="mpart__bar" aria-hidden="true"><i style="width:${pct}%"></i></span>
            <span class="mpart__n">${count}/${totalVoters}</span>
          </li>`;
        })
        .join('')}
    </ul>
    <p class="hint">Los precios votados no se muestran hasta cerrar la votación para evitar condicionarse entre compañeros.</p>
  </section>`;
}

/**
 * Calcula qué votos se descartaron por la media recortada al 15% (mín. 1 por extremo
 * cuando hay ≥5 votos), coincidiendo exactamente con `aggregateSeedVotes` y SQL.
 */
function markTrimmedVotes(entries) {
  const sorted = [...entries].sort((a, b) => a.value - b.value || a.name.localeCompare(b.name));
  const cut = sorted.length >= 5 ? Math.max(1, Math.floor(sorted.length * 0.15)) : 0;
  return sorted.map((item, idx) => ({
    ...item,
    trimmed: cut > 0 && (idx < cut || idx >= sorted.length - cut),
  }));
}

function marketVotesBreakdown(eligible) {
  const seedRows = state.marketSeedVotes || [];
  if (!seedRows.length) {
    return empty('Sin votaciones guardadas', 'No hay votos registrados de la subasta inicial.');
  }

  const byTarget = new Map();
  const byVoter = new Map();
  seedRows.forEach((v) => {
    const val = Number(v.value_m);
    const voter = playerById(v.voter_id);
    const list = byTarget.get(v.target_id) || [];
    list.push({
      voter_id: v.voter_id,
      name: voter?.name || 'Jugador',
      player: voter,
      value: val,
    });
    byTarget.set(v.target_id, list);

    const vAcc = byVoter.get(v.voter_id) || { sum: 0, count: 0, player: voter, name: voter?.name || 'Jugador' };
    vAcc.sum += val;
    vAcc.count += 1;
    byVoter.set(v.voter_id, vAcc);
  });

  // Ranking de quién valora más alto / más bajo (bonus salseo del vestuario)
  const voterStats = [...byVoter.values()]
    .map((x) => ({ ...x, avg: x.sum / Math.max(1, x.count) }))
    .sort((a, b) => b.avg - a.avg);

  const voterStrip = voterStats.length
    ? `<section class="mcard mcard--voters">
        <div class="mchart__head">
          <h2 class="mchart__title">Quién tasa más caro y más barato</h2>
          <span class="meta">media que puso cada uno</span>
        </div>
        <ul class="mvoters-rank">
          ${voterStats
            .map(
              (vs, i) => `<li class="mvoters-rank__row">
                <span class="mvoters-rank__pos">${i + 1}</span>
                ${avatar(vs.player, 30)}
                <span class="mvoters-rank__name">${esc(vs.name)}</span>
                <span class="mvoters-rank__bar" aria-hidden="true"><i style="width:${Math.min(100, Math.round((vs.avg / MARKET_MAX) * 100))}%"></i></span>
                <b class="mvoters-rank__avg">${esc(moneyM(vs.avg))}</b>
              </li>`
            )
            .join('')}
        </ul>
      </section>`
    : '';

  const sortedPlayers = [...eligible]
    .filter((p) => (byTarget.get(p.id) || []).length > 0)
    .sort((a, b) => Number(b.base_value_m ?? 0) - Number(a.base_value_m ?? 0) || a.name.localeCompare(b.name));

  const xPct = (val) => Math.max(2, Math.min(98, ((val - MARKET_MIN) / (MARKET_MAX - MARKET_MIN)) * 100));

  const cards = sortedPlayers
    .map((p) => {
      const marked = markTrimmedVotes(byTarget.get(p.id) || []);
      const baseVal = p.base_value_m != null ? Number(p.base_value_m) : aggregateSeedVotes(marked.map((x) => x.value));
      const meanSimple = marked.reduce((s, x) => s + x.value, 0) / marked.length;
      const minV = marked[0].value;
      const maxV = marked[marked.length - 1].value;
      const cutCount = marked.filter((x) => x.trimmed).length;
      const byValueDesc = [...marked].sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));

      const dots = marked
        .map(
          (v) => `<span class="mdot${v.trimmed ? ' is-trimmed' : ''}" style="left:${xPct(v.value).toFixed(1)}%"
            title="${esc(`${v.name}: ${moneyM(v.value)}${v.trimmed ? ' (descartado)' : ''}`)}"></span>`
        )
        .join('');

      const rows = byValueDesc
        .map(
          (v) => `<li class="mvdetail__row${v.trimmed ? ' is-trimmed' : ''}">
            ${avatar(v.player, 30)}
            <span class="mvdetail__name">${esc(v.name)}</span>
            ${v.trimmed ? '<span class="pill">Descartado</span>' : ''}
            <b class="mvdetail__val">${esc(moneyM(v.value))}</b>
          </li>`
        )
        .join('');

      return `<details class="mvcard">
        <summary class="mvcard__sum">
          <div class="mvcard__top">
            ${avatar(p, 46)}
            <div class="mvcard__who">
              <b class="mvcard__name">${esc(p.name)}</b>
              <span class="mvcard__meta">${esc(plural(marked.length, 'voto', 'votos'))} · Rango ${esc(moneyM(minV))}–${esc(moneyM(maxV))} · Media ${esc(moneyM(meanSimple))}</span>
            </div>
            <div class="mvcard__end">
              <b class="mval">${esc(moneyM(baseVal))}</b>
              <span class="mvcard__hint">Ver votos</span>
            </div>
          </div>
          <div class="mdots" aria-label="Distribución de votos de ${esc(p.name)}">
            <span class="mdots__track"></span>
            ${dots}
            ${baseVal != null ? `<span class="mdots__avg" style="left:${xPct(baseVal).toFixed(1)}%" title="Valor final: ${esc(moneyM(baseVal))}"></span>` : ''}
          </div>
        </summary>
        <div class="mvdetail">
          <ul class="mvdetail__list">${rows}</ul>
          ${cutCount ? `<p class="hint">Se descartaron los ${cutCount === 2 ? 'dos extremos (el más alto y el más bajo)' : `${cutCount} extremos`} al aplicar la media recortada.</p>` : ''}
        </div>
      </details>`;
    })
    .join('');

  return `${voterStrip}
    <div class="mvlist">${cards}</div>`;
}

let marketFilter = 'auto';

export async function marketView() {
  const eligible = state.players.filter((p) => p.active !== false && p.can_vote !== false);
  const me = state.me ? playerById(state.me) : null;
  const canVote = Boolean(state.marketVotingOpen && me && me.can_vote !== false);

  const myMap = new Map();
  const byTarget = new Map();
  state.marketSeedVotes.forEach((v) => {
    const list = byTarget.get(v.target_id) || [];
    list.push(Number(v.value_m));
    byTarget.set(v.target_id, list);
    if (state.me && v.voter_id === state.me) myMap.set(v.target_id, Number(v.value_m));
  });

  const votableTargets = eligible.filter((p) => p.id !== state.me || state.allowSelfVote);
  const myDone = canVote ? votableTargets.filter((p) => myMap.has(p.id)).length : 0;
  const myTotal = votableTargets.length;
  const myPct = myTotal ? Math.round((myDone / myTotal) * 100) : 0;
  const nextPending = canVote ? votableTargets.find((p) => !myMap.has(p.id)) : null;

  const valued = eligible.filter((p) => p.market != null);
  const totalSquadValue = valued.reduce((sum, p) => sum + p.market.displayValue, 0);
  const avgValue = valued.length ? Math.round(totalSquadValue / valued.length) : null;
  const mostExpensive = valued.length ? [...valued].sort((a, b) => b.market.value - a.market.value)[0] : null;
  const hasMarketHistory = valued.some((p) => p.market.history.length > 0);
  const topRiser = [...valued].filter((p) => p.market.lastDelta > 0).sort((a, b) => b.market.lastDelta - a.market.lastDelta)[0] || null;
  const topFaller = [...valued].filter((p) => p.market.lastDelta < 0).sort((a, b) => a.market.lastDelta - b.market.lastDelta)[0] || null;

  const hasSeedVotes = !state.marketVotingOpen && state.marketSeedVotes.length > 0;
  const tabs = state.marketVotingOpen
    ? [
        { key: 'todos', label: 'Todos' },
        { key: 'pendientes', label: 'Sin valorar' },
        { key: 'valorados', label: 'Valorados' },
      ]
    : [
        { key: 'valor', label: 'Valor' },
        { key: 'subidas', label: 'Subidas' },
        { key: 'bajadas', label: 'Bajadas' },
        { key: 'variacion', label: 'Mayor cambio' },
        ...(hasSeedVotes ? [{ key: 'votos', label: 'Votos' }] : []),
      ];

  const defaultTab = tabs[0].key;
  const activeTab = tabs.some((t) => t.key === marketFilter) ? marketFilter : defaultTab;

  const kpis = state.marketVotingOpen
    ? `<div class="mkpis">
        <div class="mkpi"><span class="mkpi__l">Rango</span><b class="mkpi__v">€${MARKET_MIN}–${MARKET_MAX}M</b></div>
        <div class="mkpi"><span class="mkpi__l">Jugadores</span><b class="mkpi__v">${eligible.length}</b></div>
        <div class="mkpi"><span class="mkpi__l">Votos emitidos</span><b class="mkpi__v">${state.marketSeedVotes.length}</b></div>
        <div class="mkpi"><span class="mkpi__l">Tu progreso</span><b class="mkpi__v mkpi__v--acid">${canVote ? `${myDone}/${myTotal}` : '—'}</b></div>
      </div>`
    : valued.length
      ? `<div class="mkpis">
          <div class="mkpi"><span class="mkpi__l">Valor total</span><b class="mkpi__v">${esc(moneyM(totalSquadValue))}</b></div>
          <div class="mkpi"><span class="mkpi__l">Valor medio</span><b class="mkpi__v">${esc(moneyM(avgValue))}</b></div>
          <div class="mkpi"><span class="mkpi__l">Más caro</span><b class="mkpi__v mkpi__v--acid">${mostExpensive ? esc(moneyM(mostExpensive.market.displayValue)) : '—'}</b>${mostExpensive ? `<span class="mkpi__s">${esc(mostExpensive.name)}</span>` : ''}</div>
          <div class="mkpi"><span class="mkpi__l">Top movimiento</span><b class="mkpi__v ${topRiser ? 'mkpi__v--acid' : topFaller ? 'mkpi__v--bad' : ''}">${topRiser ? `+€${Math.round(topRiser.market.lastDelta)}M` : topFaller ? `-€${Math.abs(Math.round(topFaller.market.lastDelta))}M` : '—'}</b>${topRiser ? `<span class="mkpi__s">${esc(topRiser.name)}</span>` : topFaller ? `<span class="mkpi__s">${esc(topFaller.name)}</span>` : ''}</div>
        </div>`
      : '';

  const progressBox =
    canVote
      ? `<section class="prog mprog" aria-label="Progreso de valoración">
          <div class="prog__row">
            <b>${myDone === myTotal ? 'Ya has valorado a toda la plantilla' : `Has valorado a ${myDone} de ${myTotal}`}</b>
            <span>${myPct}%</span>
          </div>
          <div class="prog__bar"><i style="--p:${myPct / 100}"></i></div>
          ${nextPending ? `<button class="btn btn--acid btn--sm mprog__cta" type="button" id="voteNextBtn">Valorar siguiente: ${esc(nextPending.name)}</button>` : ''}
        </section>`
      : state.marketVotingOpen
        ? `<p class="notice">${me?.can_vote === false ? 'Los comodines no votan en el mercado por ahora.' : 'Elige quién eres en la portada para votar valores iniciales.'}</p>`
        : '';

  const getFiltered = () => {
    const list = [...eligible];
    if (state.marketVotingOpen) {
      if (activeTab === 'pendientes') return list.filter((p) => (p.id !== state.me || state.allowSelfVote) && !myMap.has(p.id));
      if (activeTab === 'valorados') return list.filter((p) => myMap.has(p.id));
      return list;
    }
    if (activeTab === 'subidas') {
      return list
        .filter((p) => p.market)
        .sort((a, b) => b.market.lastDelta - a.market.lastDelta || b.market.value - a.market.value);
    }
    if (activeTab === 'bajadas') {
      return list
        .filter((p) => p.market)
        .sort((a, b) => a.market.lastDelta - b.market.lastDelta || b.market.value - a.market.value);
    }
    if (activeTab === 'variacion') {
      return list
        .filter((p) => p.market)
        .sort((a, b) => Math.abs(b.market.lastDeltaPct) - Math.abs(a.market.lastDeltaPct));
    }
    return list.sort((a, b) => (b.market?.value ?? -1) - (a.market?.value ?? -1) || a.name.localeCompare(b.name));
  };

  const renderRows = () => {
    const list = getFiltered();
    if (!list.length) {
      return `<p class="hint mlist__empty">${
        activeTab === 'pendientes' ? 'No te falta nadie por valorar.' : 'Todavía no hay jugadores en esta vista.'
      }</p>`;
    }

    return list
      .map((p, idx) => {
        const votes = byTarget.get(p.id) || [];
        const mine = myMap.get(p.id) ?? null;
        const self = Boolean(state.me && p.id === state.me && !state.allowSelfVote);
        const clickable = canVote && !self;
        const sub = state.marketVotingOpen
          ? `${p.shirt_number ? `#${pad2(p.shirt_number)} · ` : ''}${plural(votes.length, 'voto', 'votos')}${self ? ' · Tú' : ''}`
          : `${p.shirt_number ? `#${pad2(p.shirt_number)} · ` : ''}${p.market ? `Salida ${moneyM(p.market.baseValue)}` : 'Sin precio fijado'}`;

        if (state.marketVotingOpen) {
          return `<li><button class="mrow2${clickable && mine == null ? ' mrow2--todo' : ''}" type="button" data-mplayer="${esc(p.id)}"${clickable ? '' : ' disabled'}>
            ${avatar(p, 50)}
            <span class="mrow2__who">
              <b class="mrow2__name">${esc(p.name)}</b>
              <span class="mrow2__sub">${esc(sub)}</span>
              ${clickable && mine == null ? '<span class="pill pill--acid">Falta tu valor</span>' : mine != null ? '<span class="pill">Guardado</span>' : ''}
            </span>
            <span class="mrow2__end">
              <b class="mval">${esc(mine != null ? moneyM(mine) : '—')}</b>
            </span>
          </button></li>`;
        }

        const totalDelta = p.market ? p.market.value - p.market.baseValue : 0;
        return `<li><a class="mrow2 mrow2--live" href="${href('jugador', p.id)}">
          <span class="mrow2__rank">${idx + 1}</span>
          ${avatar(p, 50)}
          <span class="mrow2__who">
            <b class="mrow2__name">${esc(p.name)}</b>
            <span class="mrow2__sub">${esc(sub)}</span>
            ${p.market?.history.length ? `<span class="mrow2__total">Desde salida: ${totalDelta >= 0 ? '+' : ''}€${Math.round(totalDelta)}M</span>` : ''}
          </span>
          <span class="mrow2__spark">${marketSparklineSVG(p.market, 72, 26)}</span>
          <span class="mrow2__end">
            <b class="mval">${esc(p.market ? moneyM(p.market.displayValue) : '–')}</b>
            ${p.market?.lastReason ? marketDeltaBadge(p.market.lastDelta) : '<span class="mdelta mdelta--flat">Base</span>'}
          </span>
        </a></li>`;
      })
      .join('');
  };

  const chartSection = hasMarketHistory
    ? marketOverviewChart(eligible)
    : state.marketVotingOpen
      ? marketParticipationChart(eligible, byTarget)
      : '';

  const moversSection = hasMarketHistory ? marketMoversPanel(eligible) : '';

  const html = `<div class="view view--market">
    ${pageTitle(
      'Mercado',
      state.marketVotingOpen
        ? `Votación inicial abierta para no comodines. Escribe un valor entre €${MARKET_MIN}M y €${MARKET_MAX}M.`
        : hasMarketHistory
          ? `Cotizaciones, subidas y bajadas del vestuario (€${MARKET_MIN}M–€${MARKET_MAX}M).`
          : `Valor de mercado del vestuario (€${MARKET_MIN}M–€${MARKET_MAX}M).`
    )}
    ${progressBox}
    ${kpis}
    ${
      !state.marketVotingOpen && !state.marketEnabled
        ? empty('Mercado cerrado', 'El admin todavía no ha abierto la votación de valores iniciales.')
        : `${chartSection}
           ${moversSection}
           ${section(state.marketVotingOpen ? 'Plantilla elegible' : 'Cotizaciones')}
           <div class="seg" role="tablist" aria-label="Filtrar mercado">
             ${tabs
               .map(
                 (t) => `<button class="seg__btn${t.key === activeTab ? ' is-on' : ''}" type="button" role="tab"
                   aria-selected="${t.key === activeTab}" data-mfilter="${t.key}">${esc(t.label)}</button>`
               )
               .join('')}
           </div>
           ${
             activeTab === 'votos'
               ? marketVotesBreakdown(eligible)
               : `<ul class="mlist2" id="marketList">${renderRows()}</ul>`
           }`
    }
    <p class="hint">Los comodines no entran en el mercado por ahora. Los valores fluctúan al cerrar cada partido con expectativa según precio, racha, MVP, goles, resultado e inactividad.</p>
  </div>`;

  return {
    html,
    mount(root) {
      const refresh = async () => {
        await loadCore();
        const next = await marketView();
        root.innerHTML = next.html;
        next.mount(root);
      };

      const bindRows = () => {
        root.querySelectorAll('[data-mplayer]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const player = playerById(btn.dataset.mplayer);
            if (!player) return;
            openMarketVoteSheet(player, myMap.get(player.id) ?? null, refresh, votableTargets, myMap);
          });
        });
      };
      bindRows();

      root.querySelector('#voteNextBtn')?.addEventListener('click', () => {
        if (!nextPending) return;
        openMarketVoteSheet(nextPending, null, refresh, votableTargets, myMap);
      });

      root.querySelectorAll('[data-mfilter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          marketFilter = btn.dataset.mfilter;
          refresh();
        });
      });

      // Enfocar una curva concreta en la gráfica principal
      let focused = null;
      const focusBtns = [...root.querySelectorAll('[data-focus-series]')];
      const seriesNodes = [...root.querySelectorAll('[data-series]')];
      focusBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.focusSeries;
          focused = focused === id ? null : id;
          focusBtns.forEach((b) => b.classList.toggle('is-on', focused === b.dataset.focusSeries));
          seriesNodes.forEach((node) => {
            node.classList.toggle('is-dim', focused != null && node.dataset.series !== focused);
            node.classList.toggle('is-focus', focused != null && node.dataset.series === focused);
          });
        });
      });
    },
  };
}

/** Hoja móvil para escribir un valor entero entre 5 y 200M (sin botones + / -) + atajos rápidos. */
export function openMarketValueSheet({ title, subtitle, initialValue, submitLabel, secondaryAction, onSave }) {
  const actions = [
    { id: 'cancel', label: 'Cancelar', variant: 'btn--ghost', onClick: () => s.close() },
    { id: 'save', label: submitLabel, variant: 'btn--acid', onClick: () => handleSave(false) },
  ];
  if (secondaryAction) {
    actions.splice(1, 0, {
      id: 'next',
      label: secondaryAction.label,
      variant: 'btn--ghost',
      onClick: () => handleSave(true),
    });
  }

  const s = sheet({
    title,
    subtitle,
    body: `<form class="mvote" id="mvoteForm" novalidate>
      <label class="field__label" for="mvoteInput">Valor (€${MARKET_MIN}M – €${MARKET_MAX}M)</label>
      <div class="mvote__field">
        <input class="input mvote__input" id="mvoteInput" name="value" type="text"
          inputmode="numeric" pattern="[0-9]*" maxlength="3" autocomplete="off"
          placeholder="${MARKET_MIN}–${MARKET_MAX}" value="${initialValue != null ? esc(Math.round(initialValue)) : ''}">
        <span class="mvote__unit" aria-hidden="true">M €</span>
      </div>
      <div class="mvote__chips" role="group" aria-label="Atajos de valor">
        ${MARKET_QUICK_PICKS.map(
          (v) => `<button class="mvote__chip" type="button" data-quick="${v}">${v}M</button>`
        ).join('')}
      </div>
      <p class="formerr" id="mvoteErr" hidden></p>
    </form>`,
    actions,
  });

  const form = s.el.querySelector('#mvoteForm');
  const input = s.el.querySelector('#mvoteInput');
  const err = s.el.querySelector('#mvoteErr');
  const saveBtn = s.action('save');
  const nextBtn = s.action('next');

  const syncChips = () => {
    const val = parseMarketInput(input.value);
    s.el.querySelectorAll('[data-quick]').forEach((chip) => {
      chip.classList.toggle('is-on', Number(chip.dataset.quick) === val);
    });
    err.hidden = true;
  };

  input.addEventListener('input', () => {
    input.value = input.value.replace(/[^\d]/g, '').slice(0, 3);
    syncChips();
  });

  s.el.querySelectorAll('[data-quick]').forEach((chip) => {
    chip.addEventListener('click', () => {
      input.value = chip.dataset.quick;
      syncChips();
      input.focus();
    });
  });

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    handleSave(Boolean(secondaryAction));
  });

  async function handleSave(goNext) {
    const parsed = parseMarketInput(input.value);
    if (parsed == null) {
      err.hidden = false;
      err.textContent = `Escribe un número entero entre ${MARKET_MIN} y ${MARKET_MAX}.`;
      input.focus();
      return;
    }
    saveBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    const activeBtn = goNext && nextBtn ? nextBtn : saveBtn;
    const prevLabel = activeBtn.textContent;
    activeBtn.textContent = 'Guardando…';
    try {
      await onSave(parsed, goNext);
      s.close();
      if (goNext && secondaryAction?.after) {
        setTimeout(() => secondaryAction.after(), 180);
      }
    } catch (e) {
      err.hidden = false;
      err.textContent = errorMessage(e);
      saveBtn.disabled = false;
      if (nextBtn) nextBtn.disabled = false;
      activeBtn.textContent = prevLabel;
    }
  }

  syncChips();
  setTimeout(() => input.focus(), 60);
}

function openMarketVoteSheet(player, currentValue, refresh, votableTargets = [], myMap = new Map()) {
  const remaining = votableTargets.filter((p) => p.id !== player.id && !myMap.has(p.id));
  const nextUp = remaining[0] || null;

  openMarketValueSheet({
    title: player.name,
    subtitle: 'Precio de salida (puedes cambiarlo mientras siga abierto)',
    initialValue: currentValue,
    submitLabel: 'Guardar',
    secondaryAction: nextUp
      ? {
          label: 'Guardar y siguiente',
          after: () => openMarketVoteSheet(nextUp, myMap.get(nextUp.id) ?? null, refresh, votableTargets, myMap),
        }
      : null,
    onSave: async (value) => {
      await castMarketSeedVote(player.id, value);
      myMap.set(player.id, value);
      toast(`${player.name}: ${moneyM(value)} guardado`, 'vote');
      await refresh();
    },
  });
}
