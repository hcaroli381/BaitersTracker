import { esc, sb } from './core.js';

export async function matchChronicle(matchId) {
  const { data, error } = await sb().from('match_chronicles')
    .select('title, intro, highlights')
    .eq('match_id', matchId)
    .maybeSingle();

  if (error) return '<p class="notice">No se ha podido cargar la crónica. Recarga para volver a intentarlo.</p>';
  if (!data) return '<p class="hint">Este partido todavía no tiene crónica.</p>';

  return `<article class="chronicle">
    <h2 class="chronicle__title">${esc(data.title)}</h2>
    <p class="chronicle__intro">${esc(data.intro)}</p>
    <ul class="chronicle__list">
      ${data.highlights.map(({ emoji, player, text }) => `<li>
        <span aria-hidden="true">${esc(emoji)}</span>
        <p><strong>${esc(player)}.</strong> ${esc(text)}</p>
      </li>`).join('')}
    </ul>
  </article>`;
}
