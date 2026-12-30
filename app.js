const $ = (selector) => document.querySelector(selector);
const els = {
  form: $('#search-form'), query: $('#query'), from: $('#year-from'), to: $('#year-to'), oa: $('#open-access'),
  clear: $('#clear-search'), results: $('#results'), status: $('#status'), title: $('#results-title'), meta: $('#results-meta'),
  pagination: $('#pagination'), more: $('#load-more'), savedResults: $('#saved-results'), savedEmpty: $('#saved-empty'),
  savedCount: $('#saved-count'), toast: $('#toast'), dialog: $('#about-dialog'), discover: $('#discover-page'), savedPage: $('#saved-page'),
  crumb: $('#breadcrumb-page'), sort: $('#sort-order'), themeToggle: $('#theme-toggle'), themeLabel: $('#theme-label')
};
const thisYear = new Date().getFullYear();
for (let year = thisYear; year >= 1900; year--) {
  for (const select of [els.from, els.to]) {
    const option = document.createElement('option'); option.value = String(year); option.textContent = String(year); select.append(option);
  }
}
let currentQuery = '';
let cursor = null;
let resultCount = 0;
let activeRequest = 0;
let searchController;
let toastTimer;
const readSaved = () => { try { return JSON.parse(localStorage.getItem('researchpilot-saved') || '[]'); } catch { return []; } };
let saved = readSaved();
const persistSaved = () => { localStorage.setItem('researchpilot-saved', JSON.stringify(saved)); els.savedCount.textContent = saved.length; };
persistSaved();

function showToast(message) {
  els.toast.textContent = message; els.toast.classList.add('show'); clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2300);
}
function setStatus(message, error = false) {
  els.status.hidden = false; els.status.classList.toggle('error', error); els.status.innerHTML = '<span class="status-line"></span>';
  els.status.append(document.createTextNode(message));
}
function reconstructedAbstract(index) {
  if (!index || typeof index !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(index)) for (const position of positions) words[position] = word;
  return words.filter(Boolean).join(' ');
}
function cleanText(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
function escapeText(value) { return String(value || '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char])); }
function safeLink(value) { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : '#'; } catch { return '#'; } }
function authorLine(work) {
  const names = (work.authorships || []).slice(0, 4).map(item => item.author?.display_name).filter(Boolean);
  if ((work.authorships || []).length > 4) names.push('et al.');
  return names.length ? names.join(', ') : 'Author information unavailable';
}
function paperCard(work) {
  const id = work.id || work.doi || work.title;
  const isSaved = saved.some(item => item.id === id);
  const title = cleanText(work.title) || 'Untitled work';
  const abstract = cleanText(work.abstract_text || reconstructedAbstract(work.abstract_inverted_index)) || 'No abstract is available for this paper.';
  const outlet = work.primary_location?.source?.display_name || work.host_venue?.display_name || 'Publication details unavailable';
  const year = work.publication_year || 'Year unavailable';
  const paperUrl = safeLink(work.doi || work.primary_location?.landing_page_url || work.id || '#');
  const oa = work.open_access?.is_oa;
  const abstractPreview = abstract.length > 430 ? abstract.slice(0, 427).trimEnd() + '…' : abstract;
  const article = document.createElement('article'); article.className = 'paper-card'; article.dataset.paperId = id;
  article.innerHTML = `<div><a class="paper-title" href="${escapeText(paperUrl)}" target="_blank" rel="noreferrer">${escapeText(title)}</a><p class="paper-authors">${escapeText(authorLine(work))}</p><p class="paper-abstract">${escapeText(abstractPreview)}</p>${abstract.length > 430 ? '<button class="abstract-toggle" type="button" aria-expanded="false">Read full abstract</button>' : ''}<div class="paper-meta"><span>${escapeText(String(year))}</span><i class="meta-dot"></i><span>${escapeText(outlet)}</span>${oa ? '<i class="meta-dot"></i><span class="oa-badge">Open access</span>' : ''}</div></div><div class="paper-actions"><button class="icon-button save-button ${isSaved ? 'saved' : ''}" type="button" aria-label="${isSaved ? 'Remove from saved papers' : 'Save paper'}" title="${isSaved ? 'Remove from saved papers' : 'Save paper'}"><span class="save-glyph" aria-hidden="true"></span></button><a class="icon-button" href="${escapeText(paperUrl)}" target="_blank" rel="noreferrer" aria-label="Open paper" title="Open paper"><span class="open-glyph" aria-hidden="true">↗</span></a></div>`;
  article.querySelector('.save-button').addEventListener('click', () => toggleSaved(work));
  const abstractToggle = article.querySelector('.abstract-toggle');
  abstractToggle?.addEventListener('click', () => {
    const expanded = abstractToggle.getAttribute('aria-expanded') === 'true';
    article.querySelector('.paper-abstract').textContent = expanded ? abstractPreview : abstract;
    abstractToggle.setAttribute('aria-expanded', String(!expanded));
    abstractToggle.textContent = expanded ? 'Read full abstract' : 'Show less';
  });
  return article;
}
function refreshSavedUi() {
  els.savedCount.textContent = saved.length;
  if (!els.savedPage.hidden) renderSaved();
  document.querySelectorAll('.paper-card').forEach(card => {
    const button = card.querySelector('.save-button');
    const selected = saved.some(item => item.id === card.dataset.paperId);
    button.classList.toggle('saved', selected);
    button.setAttribute('aria-label', selected ? 'Remove from saved papers' : 'Save paper');
    button.title = selected ? 'Remove from saved papers' : 'Save paper';
  });
}
function paperEntry(work) {
  const id = work.id || work.doi || work.title;
  return {id, work: {
    id: work.id, title: work.title, doi: work.doi, publication_year: work.publication_year,
    authorships: (work.authorships || []).slice(0, 20).map(item => ({author: {display_name: item.author?.display_name}})),
    abstract_text: cleanText(work.abstract_text || reconstructedAbstract(work.abstract_inverted_index)).slice(0, 5000),
    primary_location: {landing_page_url: work.primary_location?.landing_page_url, source: {display_name: work.primary_location?.source?.display_name || work.host_venue?.display_name}},
    open_access: {is_oa: Boolean(work.open_access?.is_oa)}
  }};
}
async function toggleSaved(work) {
  const entry = paperEntry(work);
  const id = entry.id;
  const exists = saved.some(item => item.id === id);
  try {
    if (window.researchAccount?.user) await window.researchAccount.updateSaved(exists ? 'DELETE' : 'PUT', exists ? {id} : entry);
    if (exists) saved = saved.filter(item => item.id !== id);
    else saved.push(entry);
    if (!window.researchAccount?.user) persistSaved();
    refreshSavedUi();
    showToast(exists ? 'Removed from your reading list' : 'Saved to your reading list');
  } catch (error) {
    showToast(error.message || 'Could not update your reading list');
  }
}
async function runSearch(search, replace = true) {
  const requestId = ++activeRequest;
  searchController?.abort();
  searchController = new AbortController();
  if (replace) { currentQuery = search; cursor = null; resultCount = 0; els.results.replaceChildren(); els.pagination.hidden = true; }
  els.title.textContent = search ? `Papers on “${search}”` : 'Recently published research';
  els.meta.textContent = resultCount ? `${resultCount} shown` : '';
  setStatus(replace ? 'Looking across scholarly research…' : 'Finding more papers…');
  try {
    const response = await fetch('/api/papers/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: searchController.signal,
      body: JSON.stringify({ search, from: els.from.value, to: els.to.value, oa: els.oa.checked, sort: els.sort.value, cursor: cursor || '*' })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Paper search is temporarily unavailable.');
    if (requestId !== activeRequest) return;
    cursor = data.meta?.next_cursor || null;
    const works = data.results || [];
    if (replace) els.results.replaceChildren();
    for (const work of works) els.results.append(paperCard(work));
    resultCount += works.length;
    els.meta.textContent = `${resultCount} shown`;
    els.status.hidden = true;
    if (!resultCount) setStatus('No papers matched these filters. Try a broader topic or date range.');
    els.pagination.hidden = !cursor || works.length === 0;
  } catch (error) {
    if (requestId !== activeRequest) return;
    if (error.name === 'AbortError') return;
    setStatus(error instanceof TypeError ? 'Could not connect to the research server.' : error.message || 'Something went wrong while finding papers.', true);
  }
}
function renderSaved() {
  els.savedResults.replaceChildren();
  for (const entry of saved) els.savedResults.append(paperCard(entry.work));
  els.savedEmpty.hidden = saved.length > 0;
}
function goTo(page) {
  const showSaved = page === 'saved';
  els.discover.hidden = showSaved; els.savedPage.hidden = !showSaved;
  els.crumb.textContent = showSaved ? 'Saved papers' : 'Discover';
  document.querySelectorAll('.nav-item[data-page]').forEach(link => link.classList.toggle('active', link.dataset.page === page));
  if (showSaved) renderSaved();
  else if (!els.results.children.length) runSearch('');
  history.replaceState(null, '', showSaved ? '#saved' : '#discover');
}
els.form.addEventListener('submit', event => { event.preventDefault(); const search = els.query.value.trim(); if (!search) return; els.clear.hidden = false; goTo('discover'); runSearch(search); });
els.clear.addEventListener('click', () => { els.query.value = ''; els.clear.hidden = true; els.query.focus(); });
els.more.addEventListener('click', () => runSearch(currentQuery, false));
els.sort.addEventListener('change', () => runSearch(currentQuery));
for (const control of [els.from, els.to, els.oa]) control.addEventListener('change', () => { if (currentQuery || els.query.value.trim()) runSearch(currentQuery || els.query.value.trim()); });
document.querySelectorAll('.nav-item[data-page]').forEach(link => link.addEventListener('click', event => { event.preventDefault(); goTo(link.dataset.page); }));
$('#browse-papers').addEventListener('click', () => goTo('discover'));
$('#about-link').addEventListener('click', event => { event.preventDefault(); els.dialog.showModal(); });
$('#close-about').addEventListener('click', () => els.dialog.close());
els.dialog.addEventListener('click', event => { if (event.target === els.dialog) els.dialog.close(); });
function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  els.themeToggle.setAttribute('aria-pressed', String(dark));
  els.themeToggle.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
  els.themeLabel.textContent = dark ? 'Light mode' : 'Dark mode';
  document.querySelector('meta[name="theme-color"]').content = dark ? '#151618' : '#f4f5f6';
  if (localStorage.getItem('researchpilot-remember-theme') !== 'no') {
    localStorage.setItem('researchpilot-theme', dark ? 'dark' : 'light');
  }
}
applyTheme(localStorage.getItem('researchpilot-theme') || 'light');
els.themeToggle.addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
if (location.hash === '#saved') goTo('saved'); else runSearch('');
