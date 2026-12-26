/**
 * FA 提示词仓 · Studio — page controller (no framework, no build step).
 * All repository logic lives on the server (core); this file only renders,
 * edits drafts and talks to the token-protected JSON API.
 */
import {
  buildSegments,
  charCount,
  countPlaceholders,
  escapeHtml,
  excerptOf,
  formatCount,
  formatTime,
  highlightHtml,
  parseTags,
  renderMarkdown,
  searchTerms,
  shortRepoRev,
  shortRev,
  syncDotOn,
  syncRowText,
  validateSegment,
} from './lib.js';

/* ------------------------------------------------------------------ utils */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(node, child);
      continue;
    }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function icon(name, cls = 'ico') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const keyOf = (ref) => `${ref.category}/${ref.slug}`;
const refOfKey = (key) => {
  const index = key.indexOf('/');
  return { category: key.slice(0, index), slug: key.slice(index + 1) };
};
const isNarrow = () => window.matchMedia('(max-width: 1159px)').matches;

class ApiFail extends Error {
  constructor(status, error) {
    super(error?.message || '请求失败');
    this.name = 'ApiFail';
    this.status = status;
    this.code = error?.code || 'HTTP_ERROR';
    this.details = error?.details;
  }
}

/* ------------------------------------------------------------------ state */

const TOKEN = document.querySelector('meta[name="fa-studio-token"]')?.getAttribute('content') || '';

const state = {
  token: TOKEN,
  prefix: 'fa',
  version: '1.0.0',
  repo: { root: '', promptCount: 0, revision: '' },
  categories: [],
  prompts: [],
  issues: [],
  repoOk: true,
  sync: null,
  syncError: null,
  scope: 'all',
  query: '',
  searching: false,
  search: null,
  searchMs: 0,
  searchSeq: 0,
  kbIndex: -1,
  mode: 'overview', // overview | edit | new
  selectedKey: null,
  prompt: null,
  draft: null,
  original: null,
  saving: false,
  pane: 'split',
  banner: null,
  mobileView: 'list',
  drawerOpen: false,
  vars: null,
  importState: null,
  lastCategory: '',
};

/* -------------------------------------------------------------------- api */

async function api(path, options = {}) {
  const method = options.method ?? 'GET';
  const headers = { 'X-FA-Token': state.token };
  const init = { method, headers, cache: 'no-store', credentials: 'same-origin' };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiFail(0, { code: 'NETWORK', message: '无法连接本地 Studio 服务，请确认终端里的进程仍在运行。' });
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = payload && typeof payload === 'object' && payload.error ? payload.error : { code: `HTTP_${response.status}`, message: `请求失败（HTTP ${response.status}）` };
    throw new ApiFail(response.status, error);
  }
  return payload;
}

const FIELD_LABELS = { title: '标题', slug: '短名', category: '分类', tags: '标签', description: '描述', pinned: '置顶', variables: '变量', body: '正文' };

function issueText(error) {
  const issues = error?.details?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .slice(0, 4)
      .map((issue) => `${FIELD_LABELS[issue.field] ?? issue.field ?? '内容'}：${issue.localMessage ?? issue.message}`)
      .join('；');
  }
  if (error?.details?.variable) return `必填变量「${error.details.variable}」还没有填写。`;
  return error?.message || '请求失败';
}

function messageOf(error) {
  if (!error) return '未知错误';
  if (error instanceof ApiFail) {
    switch (error.code) {
      case 'UNAUTHORIZED': return '会话令牌已失效，请刷新页面';
      case 'FORBIDDEN_HOST':
      case 'FORBIDDEN_ORIGIN':
      case 'ORIGIN_REQUIRED': return '请求来源校验未通过';
      case 'CONFLICT': return '文件已被外部修改';
      case 'NOT_FOUND': return '文件不存在或已被移除';
      case 'UNSAFE_PATH': return '路径不安全，已拒绝';
      case 'VALIDATION_FAILED': return issueText(error);
      case 'INVALID_JSON': return '请求格式不正确';
      case 'PAYLOAD_TOO_LARGE': return '内容太大，超过大小限制';
      default: return error.message || '请求失败';
    }
  }
  return error.message || '请求失败';
}

/* ------------------------------------------------------------------ toast */

let toastTimer = null;
function toast(message, tone = 'ok') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast${tone === 'error' ? ' tone-error' : ''}`;
  el.hidden = false;
  // force a frame so the transition runs when re-showing
  void el.offsetWidth;
  el.classList.add('is-show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('is-show');
    toastTimer = setTimeout(() => {
      if (!el.classList.contains('is-show')) el.hidden = true;
    }, 260);
  }, 3200);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea fallback
  }
  try {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.top = '0';
    helper.style.left = '-9999px';
    helper.style.opacity = '0';
    document.body.append(helper);
    helper.select();
    helper.setSelectionRange(0, helper.value.length);
    const ok = document.execCommand('copy');
    helper.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ theme */

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const btn = $('#theme-toggle');
  const label = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  btn.setAttribute('aria-label', label);
  btn.title = label;
  try {
    localStorage.setItem('fa-studio-theme', theme);
  } catch {
    // storage may be unavailable
  }
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem('fa-studio-theme');
  } catch {
    saved = null;
  }
  const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
  applyTheme(saved === 'light' || saved === 'dark' ? saved : prefersLight ? 'light' : 'dark');
}

/* ---------------------------------------------------------------- dialogs */

function openDialog(dialog) {
  if (!dialog.open) dialog.showModal();
}

function closeDialog(dialog) {
  if (dialog.open) dialog.close();
}

/* -------------------------------------------------------------- nav render */

function renderNav() {
  renderSidebar();
  renderPinned();
  renderSync();
  renderCategoryOptions();
}

function repoBasename(root) {
  if (!root) return '';
  const parts = String(root).split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : String(root);
}

function renderSidebar() {
  const root = state.repo.root;
  const line = $('#repo-line');
  // Show only the folder name by default; the full path stays in the tooltip.
  line.textContent = root ? repoBasename(root) : '正在读取仓库…';
  line.title = root || '';
  $('#brand-version').textContent = `v${state.version || '1.0.0'}`;

  const list = $('#cat-list');
  list.replaceChildren();
  list.append(categoryRow({ name: '全部提示词', count: state.prompts.length, active: state.scope === 'all', scope: 'all' }));
  for (const category of state.categories) {
    list.append(categoryRow({ name: category.name, count: category.promptCount, active: state.scope === category.name, scope: category.name }));
  }
}

function categoryRow({ name, count, active, scope }) {
  return h('li', null,
    h('button', {
      type: 'button',
      class: `cat-item${active ? ' is-active' : ''}`,
      'aria-current': active ? 'true' : undefined,
      title: name,
      onclick: () => setScope(scope),
    },
      icon('folder', 'ico cat-glyph'),
      h('span', { class: 'cat-name', text: name }),
      h('span', { class: 'cat-count', text: formatCount(count) }),
    ),
  );
}

function renderCategoryOptions() {
  const datalist = $('#cat-options');
  datalist.replaceChildren();
  for (const category of state.categories) datalist.append(h('option', { value: category.name }));
}

function renderPinned() {
  const list = $('#pinned-list');
  list.replaceChildren();
  const pinned = state.prompts.filter((prompt) => prompt.pinned);
  if (pinned.length === 0) {
    list.append(h('li', null, h('p', { class: 'side-empty', text: '还没有置顶的提示词。在「编辑信息」里勾选置顶。' })));
    return;
  }
  for (const prompt of pinned) {
    const key = keyOf(prompt.ref);
    list.append(h('li', null,
      h('button', {
        type: 'button',
        class: `pin-item${state.selectedKey === key ? ' is-current' : ''}`,
        title: prompt.title,
        onclick: () => openPrompt(prompt.ref),
      },
        icon('pin', 'ico pin-mark'),
        h('span', { class: 'pin-title', text: prompt.title }),
        h('span', { class: 'chip', text: prompt.category }),
        h('span', { class: 'pin-vars', text: `{{${prompt.variables.length}}}` }),
      ),
    ));
  }
}

function renderSync() {
  const list = $('#sync-list');
  list.replaceChildren();
  if (state.syncError) {
    list.append(h('li', null, h('p', { class: 'side-empty', text: '同步状态读取失败。' })));
    return;
  }
  if (!state.sync) {
    list.append(h('li', null, h('p', { class: 'side-empty', text: '正在读取同步状态…' })));
    return;
  }
  for (const target of state.sync.targets) {
    const text = syncRowText(target, state.prefix);
    list.append(h('li', null,
      h('button', { type: 'button', class: 'sync-item', title: `${target.name} · ${text}`, onclick: openSyncDialog },
        h('span', { class: `dot${syncDotOn(target) ? '' : ' off'}` }),
        h('span', { class: 'sync-name', text: target.name }),
        h('span', { class: 'sync-desc', text }),
      ),
    ));
  }
}

/* --------------------------------------------------------------- list view */

function renderIssues() {
  const container = $('#issues-banner');
  const issues = state.issues ?? [];
  if (issues.length === 0) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity !== 'error');
  const summaryText = errors.length > 0 ? `${errors.length} 个文件未通过校验，已跳过` : `${warnings.length} 条校验提醒`;
  container.hidden = false;
  container.replaceChildren(
    h('details', null,
      h('summary', null, h('span', { class: `dot${errors.length > 0 ? ' off' : ''}` }), h('span', { text: summaryText })),
      h('ul', null, issues.slice(0, 30).map((issue) => h('li', {
        text: `${issue.severity === 'error' ? '未通过' : '提醒'} · ${issue.path ?? '—'} · ${issue.localMessage ?? issue.message}`,
      }))),
    ),
  );
}

function currentSearchItems() {
  const trimmed = state.query.trim();
  if (trimmed === '' || !state.search || state.search.error) return [];
  if (state.search.q !== trimmed) return [];
  return Array.isArray(state.search.items) ? state.search.items : [];
}

function renderList() {
  const listEl = $('#prompt-list');
  const emptyEl = $('#list-empty');
  renderIssues();

  const searchActive = state.query.trim() !== '';
  const scopeLabel = state.scope === 'all' ? null : state.scope;
  let title;
  let meta = '';
  let rows = [];
  let terms = [];

  if (searchActive) {
    title = '检索结果';
    const q = state.query.trim();
    const result = state.search;
    const prefixText = scopeLabel ? `${scopeLabel} · ` : '';
    if (result && result.error) meta = `${prefixText}检索失败`;
    else if (result && result.q === q) meta = `${prefixText}共 ${formatCount(result.total)} 条 · 本地检索 ${state.searchMs} ms`;
    else meta = `${prefixText}本地检索中…`;
    terms = result && Array.isArray(result.terms) ? result.terms : searchTerms(state.query, state.prefix);
    rows = currentSearchItems();
  } else {
    title = scopeLabel ?? '全部提示词';
    rows = state.prompts.filter((prompt) => state.scope === 'all' || prompt.category === state.scope);
    meta = `${formatCount(rows.length)} 条`;
  }

  $('#list-title').textContent = title;
  $('#list-meta').textContent = meta;

  const scopeBar = $('#scope-bar');
  scopeBar.hidden = !scopeLabel;
  if (scopeLabel) $('#scope-chip').textContent = `分类：${scopeLabel}`;

  listEl.replaceChildren();
  emptyEl.replaceChildren();
  listEl.hidden = true;

  if (searchActive && state.search && state.search.error) {
    emptyEl.hidden = false;
    emptyEl.append(
      h('strong', { text: '检索失败' }),
      h('p', { text: state.search.error }),
      h('button', { type: 'button', class: 'btn ghost sm', text: '重试', onclick: () => runSearch() }),
    );
    return;
  }

  if (rows.length === 0) {
    if (searchActive && state.searching) {
      emptyEl.hidden = true;
      return;
    }
    emptyEl.hidden = false;
    if (searchActive) {
      emptyEl.append(
        h('strong', { text: '没有找到匹配的提示词' }),
        h('p', { text: scopeLabel ? `「${scopeLabel}」分类里没有匹配的条目。换个关键词，或清除分类筛选。` : '换个关键词试试；中文、拼音首字母和正文里的词都能搜。' }),
        h('button', { type: 'button', class: 'btn ghost sm', text: '清除搜索', onclick: clearSearch }),
      );
    } else if (state.prompts.length === 0) {
      emptyEl.append(h('strong', { text: '仓库还是空的' }), h('p', { text: '新建第一条提示词，或导入一份 JSON。' }));
    } else {
      emptyEl.append(h('strong', { text: '这里还没有提示词' }), h('p', { text: '换一个分类看看。' }));
    }
    return;
  }

  emptyEl.hidden = true;
  listEl.hidden = false;
  rows.forEach((prompt, index) => listEl.append(renderPromptRow(prompt, { searchMode: searchActive, terms, index })));
  const highlighted = listEl.querySelector('.p-item.kb');
  if (highlighted) highlighted.scrollIntoView({ block: 'nearest' });
}

function renderPromptRow(prompt, { searchMode, terms, index }) {
  const key = keyOf(prompt.ref);
  const active = state.mode === 'edit' && state.selectedKey === key;
  const kb = searchMode && index === state.kbIndex;
  const descSource = prompt.description || '';
  const excerptSource = prompt.excerpt || '';
  let descHtml = '';
  if (searchMode) {
    const descHit = descSource !== '' && terms.some((term) => descSource.toLowerCase().includes(term));
    const excerptHit = excerptSource !== '' && terms.some((term) => excerptSource.toLowerCase().includes(term));
    const source = excerptHit && !descHit ? excerptSource : descSource || excerptSource;
    if (source !== '') descHtml = highlightHtml(source, terms);
  } else if (descSource || excerptSource) {
    descHtml = escapeHtml(descSource || excerptSource);
  }

  return h('li', { class: 'p-row' },
    h('button', {
      type: 'button',
      class: `p-item${active ? ' is-active' : ''}${kb ? ' kb' : ''}`,
      'data-key': key,
      'aria-current': active ? 'true' : undefined,
      onclick: () => openPrompt(prompt.ref),
    },
      h('span', { class: 'p-top' },
        prompt.pinned ? icon('pin', 'ico p-pin') : null,
        h('span', { class: 'p-title', text: prompt.title }),
        h('span', { class: 'p-cat', text: prompt.category }),
      ),
      descHtml !== '' ? h('span', { class: 'p-desc', html: descHtml }) : null,
      h('span', { class: 'p-foot' },
        h('span', { class: 'p-vars', text: `{{${prompt.variables.length}}}` }),
        h('span', { text: `${formatCount(prompt.charCount ?? 0)} 字` }),
        prompt.revision ? h('span', { class: 'p-rev', text: `rev ${shortRev(prompt.revision)}` }) : null,
      ),
    ),
  );
}

/* --------------------------------------------------------------- overview */

function renderOverview() {
  const prompts = state.prompts;
  const pinned = prompts.filter((prompt) => prompt.pinned);
  $('#ov-stat-total').textContent = formatCount(prompts.length);
  $('#ov-stat-cats').textContent = formatCount(state.categories.length);
  $('#ov-stat-pinned').textContent = formatCount(pinned.length);
  $('#ov-stat-vars').textContent = formatCount(prompts.filter((prompt) => prompt.variables.length > 0).length);

  const picks = [...pinned, ...prompts.filter((prompt) => !prompt.pinned)].slice(0, 6);
  $('#ov-list-meta').textContent = prompts.length > picks.length ? `显示 ${picks.length} / ${prompts.length} 条` : `共 ${prompts.length} 条`;
  const list = $('#ov-list');
  list.replaceChildren();
  for (const prompt of picks) {
    list.append(h('li', null,
      h('button', { type: 'button', class: 'ov-item', title: prompt.description || prompt.title, onclick: () => openPrompt(prompt.ref) },
        prompt.pinned ? icon('pin', 'ico pin-mark') : null,
        h('span', { class: 'ov-name', text: prompt.title }),
        h('span', { class: 'ov-desc', text: prompt.description || prompt.excerpt || '' }),
        h('span', { class: 'chip', text: prompt.category }),
        h('span', { class: 'pin-vars', text: `{{${prompt.variables.length}}}` }),
      ),
    ));
  }

  const facts = $('#ov-facts');
  facts.replaceChildren();
  const addFact = (term, value, mono = false) => {
    facts.append(h('dt', { text: term }), h('dd', { class: mono ? 'mono' : '', text: value }));
  };
  const addStateFact = (term, on, text) => {
    facts.append(h('dt', { text: term }), h('dd', null, h('span', { class: 'fact-state' }, h('span', { class: `dot${on ? '' : ' off'}` }), h('span', { text }))));
  };
  const errorIssues = (state.issues ?? []).filter((issue) => issue.severity === 'error').length;
  const warningIssues = (state.issues ?? []).length - errorIssues;
  const synced = state.sync ? state.sync.targets.filter((target) => target.state === 'synced') : [];

  // Screenshot-safe: show only the directory name, keep the full path in title.
  const repoRootText = state.repo.root || '';
  const repoDirFact = h('dd', { class: 'mono', text: repoRootText ? repoBasename(repoRootText) : '—' });
  if (repoRootText) repoDirFact.title = repoRootText;
  facts.append(h('dt', { text: '仓库目录' }), repoDirFact);
  addFact('快照修订', state.repo.revision ? `rev ${shortRepoRev(state.repo.revision)}` : '—', true);
  addStateFact(
    '仓库校验',
    errorIssues === 0,
    errorIssues > 0 ? `${errorIssues} 个文件未通过校验${warningIssues > 0 ? ` · ${warningIssues} 条提醒` : ''}` : warningIssues > 0 ? `全部通过 · ${warningIssues} 条提醒` : '全部通过',
  );
  addStateFact('同步', synced.length > 0, synced.length > 0 ? synced.map((target) => `${target.name} ${target.count} 条`).join(' · ') : '尚未同步到客户端');
  addFact('命令前缀', `/${state.prefix}:分类:短名`, true);
}

/* -------------------------------------------------------------- workspace */

function renderWorkspace() {
  const app = $('#app');
  const empty = state.prompts.length === 0 && state.mode !== 'new';
  app.dataset.mode = empty ? 'empty' : state.mode;
  app.dataset.mobile = state.mobileView;
  const showEditor = !empty && (state.mode === 'edit' || state.mode === 'new');
  $('#overview').hidden = empty || state.mode !== 'overview';
  $('#empty-guide').hidden = !empty;
  $('#editor-view').hidden = !showEditor;
  if (empty || state.mode === 'overview') renderOverview();
  syncDrawer();
}

function renderAll() {
  renderNav();
  renderList();
  renderWorkspace();
}

function syncDrawer() {
  $('#app').classList.toggle('drawer-open', state.drawerOpen);
  $('#scrim').hidden = !state.drawerOpen;
}

function setDrawer(open) {
  state.drawerOpen = open;
  syncDrawer();
  if (open) {
    const first = $('#cat-list .cat-item.is-active') || $('#sidebar button');
    if (first) first.focus({ preventScroll: true });
  }
}

function focusSearch() {
  if (isNarrow() && state.mobileView !== 'list') {
    state.mobileView = 'list';
    state.drawerOpen = false;
    renderWorkspace();
  }
  const input = $('#search-input');
  input.focus();
  input.select();
}

function setScope(scope) {
  state.scope = scope;
  state.kbIndex = -1;
  if (isNarrow()) {
    state.drawerOpen = false;
    if (state.mobileView !== 'list' && state.mode !== 'new') state.mobileView = 'list';
  }
  renderNav();
  if (state.query.trim() !== '') runSearch(true);
  else renderList();
  renderWorkspace();
}

/* ------------------------------------------------------------------ search */

let searchTimer = null;

function updateSearchUi() {
  const hasValue = $('#search-input').value !== '';
  $('#search-clear').hidden = !hasValue;
  $('#search-kbd').hidden = hasValue;
}

function onSearchInput() {
  const input = $('#search-input');
  state.query = input.value;
  updateSearchUi();
  if (searchTimer) clearTimeout(searchTimer);
  const trimmed = state.query.trim();
  if (trimmed === '') {
    state.search = null;
    state.searching = false;
    state.searchSeq += 1;
    state.kbIndex = -1;
    renderList();
    return;
  }
  state.searching = true;
  state.kbIndex = -1;
  renderList();
  searchTimer = setTimeout(() => runSearch(), 90);
}

async function runSearch(immediate = false) {
  const q = state.query.trim();
  if (q === '') return;
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  const seq = ++state.searchSeq;
  const params = new URLSearchParams({ q });
  if (state.scope !== 'all') params.set('category', state.scope);
  state.searching = true;
  if (immediate) renderList();
  const started = performance.now();
  try {
    const data = await api(`/api/search?${params.toString()}`);
    if (seq !== state.searchSeq) return;
    state.search = data;
    state.searchMs = Math.max(0, Math.round(performance.now() - started));
    state.searching = false;
    state.kbIndex = data.items.length > 0 ? 0 : -1;
    renderList();
  } catch (error) {
    if (seq !== state.searchSeq) return;
    state.searching = false;
    state.search = { q, error: messageOf(error), items: [], total: 0, terms: [] };
    state.kbIndex = -1;
    renderList();
  }
}

function clearSearch() {
  const input = $('#search-input');
  input.value = '';
  state.query = '';
  state.search = null;
  state.searching = false;
  state.searchSeq += 1;
  state.kbIndex = -1;
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  updateSearchUi();
  renderList();
  input.focus();
}

function onSearchKeydown(event) {
  if (event.isComposing) return;
  const items = currentSearchItems();
  if (event.key === 'ArrowDown') {
    if (items.length === 0) return;
    event.preventDefault();
    state.kbIndex = state.kbIndex < 0 ? 0 : (state.kbIndex + 1) % items.length;
    renderList();
  } else if (event.key === 'ArrowUp') {
    if (items.length === 0) return;
    event.preventDefault();
    state.kbIndex = state.kbIndex <= 0 ? items.length - 1 : state.kbIndex - 1;
    renderList();
  } else if (event.key === 'Enter') {
    const item = state.kbIndex >= 0 ? items[state.kbIndex] : undefined;
    if (item) {
      event.preventDefault();
      openPrompt(item.ref);
    }
  } else if (event.key === 'Escape') {
    if (event.target.value !== '') {
      event.preventDefault();
      clearSearch();
    } else {
      event.target.blur();
    }
  }
}

/* ------------------------------------------------------------ dirty guard */

function isDirty() {
  if (!state.draft || !state.original) return false;
  const d = state.draft;
  if (state.mode === 'new') {
    return d.title !== '' || d.slug !== '' || d.body !== '' || d.description !== '' || d.tags.length > 0 || d.pinned === true;
  }
  const o = state.original;
  return (
    d.title !== o.title ||
    d.description !== o.description ||
    d.pinned !== o.pinned ||
    d.body !== o.body ||
    d.tags.join('\u0000') !== o.tags.join('\u0000')
  );
}

function confirmDiscard() {
  return new Promise((resolve) => {
    const dialog = $('#dlg-discard');
    $('#discard-name').textContent = state.draft?.title?.trim() || '未命名提示词';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.onclose = null;
      $('#discard-cancel').onclick = null;
      $('#discard-ok').onclick = null;
      if (dialog.open) dialog.close();
      resolve(value);
    };
    $('#discard-cancel').onclick = () => finish(false);
    $('#discard-ok').onclick = () => finish(true);
    dialog.onclose = () => finish(false);
    openDialog(dialog);
    $('#discard-cancel').focus();
  });
}

async function guardDirty() {
  if (!isDirty()) return true;
  return confirmDiscard();
}

/* ------------------------------------------------------------------ editor */

function renderTags(tags) {
  const box = $('#meta-tags');
  box.replaceChildren();
  for (const tag of tags) {
    box.append(h('span', { class: 'tag' }, h('span', { class: 'tag-hash', text: '#' }), tag));
  }
  box.hidden = state.mode === 'new' || tags.length === 0;
}

function renderDesc() {
  const desc = state.draft?.description ?? '';
  const el = $('#ws-desc');
  el.textContent = desc;
  el.hidden = desc.trim() === '';
}

function setBanner(banner) {
  state.banner = banner;
  renderBanner();
}

function renderBanner() {
  const el = $('#banner');
  const banner = state.banner;
  el.replaceChildren();
  if (!banner) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const actions = h('div', { class: 'banner-actions' });
  for (const action of banner.actions ?? []) {
    actions.append(h('button', {
      type: 'button',
      class: `btn sm ${action.kind === 'primary' ? 'primary' : 'ghost'}`,
      text: action.label,
      onclick: action.onClick,
    }));
  }
  el.append(
    h('div', { class: 'banner-text' }, h('strong', { text: banner.title }), h('span', { text: banner.text })),
    actions,
  );
}

function renderPreview() {
  const el = $('#preview');
  const body = state.draft?.body ?? '';
  const html = renderMarkdown(body);
  if (html.trim() === '') {
    el.innerHTML = '<p class="preview-empty">还没有正文。切到「编辑」开始写。</p>';
    return;
  }
  el.innerHTML = html;
}

function syncPane() {
  $('#editor-body').dataset.pane = state.pane;
  for (const button of $$('.seg-btn')) {
    button.setAttribute('aria-selected', button.dataset.pane === state.pane ? 'true' : 'false');
  }
}

function setPane(pane) {
  if (!['edit', 'preview', 'split'].includes(pane)) return;
  state.pane = pane;
  try {
    localStorage.setItem('fa-studio-pane', pane);
  } catch {
    // ignore storage failure
  }
  syncPane();
}

function updateSaveState() {
  if (!state.draft) return;
  const dirty = isDirty();
  const wrap = $('#save-state');
  const dot = $('#save-dot');
  const text = $('#save-text');
  const saveBtn = $('#save-btn');
  wrap.classList.toggle('is-saving', state.saving);
  wrap.classList.toggle('is-dirty', dirty && !state.saving);
  if (state.saving) {
    dot.className = 'dot off';
    text.textContent = '保存中…';
  } else if (state.mode === 'new') {
    dot.className = 'dot off';
    text.textContent = '尚未保存';
  } else if (dirty) {
    dot.className = 'dot off';
    text.textContent = '有未保存的修改';
  } else {
    dot.className = 'dot on';
    text.textContent = '已保存';
  }
  saveBtn.disabled = state.saving || (state.mode === 'edit' && !dirty);
  saveBtn.textContent = state.mode === 'new' ? '创建并保存' : '保存';
  $('#delete-btn').disabled = state.saving;
}

function refreshEditorMeta() {
  const draft = state.draft;
  if (!draft) return;
  const { names } = countPlaceholders(draft.body);
  $('#meta-counts').textContent = `${names.length} 个变量 · ${formatCount(charCount(draft.body))} 字`;
  if (state.mode === 'new') {
    $('#new-path').textContent = `${draft.category.trim() || '分类'}/${draft.slug.trim() || '短名'}.md`;
  }
  updateSaveState();
  renderPreview();
}

function fillEditor() {
  const draft = state.draft;
  const original = state.original;
  const isNew = state.mode === 'new';

  $('#title-input').value = draft.title;
  $('#body-input').value = draft.body;

  $('#new-meta').hidden = !isNew;
  $('#new-cat').value = draft.category;
  $('#new-slug').value = draft.slug;
  $('#new-path').textContent = `${draft.category.trim() || '分类'}/${draft.slug.trim() || '短名'}.md`;

  $('#meta-cat').hidden = isNew;
  $('#meta-cat').textContent = draft.category;
  renderTags(draft.tags);
  $('#meta-rev').hidden = isNew;
  $('#meta-rev').textContent = original.revision ? `rev ${shortRev(original.revision)}` : '';
  $('#cancel-new-btn').hidden = !isNew;
  $('#delete-btn').hidden = isNew;
  $('#ws-crumb').textContent = isNew ? '新建提示词 · 尚未保存' : `${draft.category} / ${draft.slug}`;

  renderDesc();
  renderBanner();
  syncPane();
  refreshEditorMeta();
  $('#overview').hidden = true;
  $('#empty-guide').hidden = true;
  $('#editor-view').hidden = false;
}

function applyPrompt(prompt) {
  state.mode = 'edit';
  state.selectedKey = keyOf(prompt.ref);
  state.prompt = prompt;
  const draft = {
    title: prompt.frontmatter.title,
    category: prompt.frontmatter.category,
    slug: prompt.frontmatter.slug,
    description: prompt.frontmatter.description,
    tags: [...prompt.frontmatter.tags],
    pinned: prompt.frontmatter.pinned,
    body: prompt.body,
  };
  state.draft = draft;
  state.original = {
    title: draft.title,
    description: draft.description,
    tags: [...draft.tags],
    pinned: draft.pinned,
    body: draft.body,
    variables: prompt.frontmatter.variables ?? [],
    revision: prompt.revision,
  };
  state.banner = null;
  state.saving = false;
  fillEditor();
}

async function openPrompt(ref, { skipGuard = false } = {}) {
  if (!skipGuard) {
    const ok = await guardDirty();
    if (!ok) return;
  }
  try {
    const data = await api(`/api/prompt?category=${encodeURIComponent(ref.category)}&slug=${encodeURIComponent(ref.slug)}`);
    applyPrompt(data.prompt);
    state.mobileView = 'prompt';
    state.drawerOpen = false;
    renderAll();
    const active = $('#prompt-list .p-item.is-active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  } catch (error) {
    if (error.code === 'NOT_FOUND') {
      toast(`打开失败 · 文件已不存在：${ref.category}/${ref.slug}`, 'error');
      await loadIndex();
      renderAll();
      return;
    }
    toast(`打开失败 · ${messageOf(error)}`, 'error');
  }
}

async function startNew() {
  const ok = await guardDirty();
  if (!ok) return;
  let category = '';
  if (state.scope !== 'all') category = state.scope;
  else if (state.lastCategory && state.categories.some((item) => item.name === state.lastCategory)) category = state.lastCategory;
  else if (state.categories.length === 1) category = state.categories[0].name;
  const draft = { title: '', category, slug: '', description: '', tags: [], pinned: false, body: '' };
  state.mode = 'new';
  state.selectedKey = null;
  state.prompt = null;
  state.draft = draft;
  state.original = { title: '', description: '', tags: [], pinned: false, body: '', variables: [], revision: null };
  state.banner = null;
  state.saving = false;
  state.mobileView = 'prompt';
  state.drawerOpen = false;
  fillEditor();
  renderAll();
  $('#title-input').focus();
}

async function openOverview({ force = false } = {}) {
  if (!force) {
    const ok = await guardDirty();
    if (!ok) return;
  }
  state.mode = 'overview';
  state.selectedKey = null;
  state.prompt = null;
  state.draft = null;
  state.original = null;
  state.banner = null;
  state.saving = false;
  state.mobileView = 'list';
  state.drawerOpen = false;
  renderAll();
}

function buildDocument() {
  const draft = state.draft;
  return {
    ref: { category: draft.category, slug: draft.slug },
    frontmatter: {
      title: draft.title.trim(),
      slug: draft.slug,
      category: draft.category,
      tags: [...draft.tags],
      description: draft.description.trim(),
      pinned: draft.pinned === true,
      variables: state.original?.variables ?? [],
    },
    body: draft.body,
  };
}

function handleSaveError(error, kind) {
  const draft = state.draft;
  const pathText = `${draft.category}/${draft.slug}.md`;
  if (error.code === 'CONFLICT' && kind === 'update') {
    const actual = error.details?.actualRevision ? `rev ${shortRev(error.details.actualRevision)}` : '更新版本';
    setBanner({
      tone: 'warn',
      title: '保存被拦下 · 文件已在外部修改',
      text: `磁盘上是 ${actual}，比编辑器所基于的版本更新。你的修改还在，没有写入。重新载入会丢弃编辑器里的内容；想保留当前修改，先复制出去。`,
      actions: [
        { label: '重新载入磁盘版本', onClick: () => reloadFromDisk() },
        { label: '复制当前全文', onClick: () => copyDraftBody() },
      ],
    });
    return;
  }
  if (error.code === 'CONFLICT' && kind === 'create') {
    setBanner({
      tone: 'error',
      title: '已存在同名文件',
      text: `${pathText} 已经在仓库里。换一个分类或短名，或直接打开那条提示词。`,
      actions: [],
    });
    return;
  }
  if (error.code === 'NOT_FOUND' && kind === 'update') {
    setBanner({
      tone: 'warn',
      title: '保存失败 · 文件已不存在',
      text: `${pathText} 在磁盘上已被移除或改名，编辑器里的内容还在。可以先复制正文，再决定是否另存为新提示词。`,
      actions: [
        { label: '复制当前全文', onClick: () => copyDraftBody() },
        { label: '重新读取仓库', onClick: () => refreshAll() },
      ],
    });
    return;
  }
  setBanner({ tone: 'error', title: kind === 'create' ? '创建失败' : '保存失败', text: issueText(error), actions: [] });
}

async function createPrompt() {
  const draft = state.draft;
  const errors = [];
  if (draft.title.trim() === '') errors.push('标题不能为空');
  const categoryCheck = validateSegment(draft.category, '分类');
  if (!categoryCheck.ok) errors.push(categoryCheck.message);
  const slugCheck = validateSegment(draft.slug, '短名');
  if (!slugCheck.ok) errors.push(slugCheck.message);
  if (errors.length > 0) {
    setBanner({ tone: 'error', title: '还不能保存', text: errors.join('；'), actions: [] });
    return;
  }
  state.saving = true;
  setBanner(null);
  updateSaveState();
  try {
    const result = await api('/api/prompt', { method: 'POST', body: { document: buildDocument() } });
    state.saving = false;
    state.lastCategory = result.ref.category;
    await loadIndex();
    const data = await api(`/api/prompt?category=${encodeURIComponent(result.ref.category)}&slug=${encodeURIComponent(result.ref.slug)}`);
    applyPrompt(data.prompt);
    state.mobileView = 'prompt';
    renderAll();
    toast(`已创建 · ${result.relativePath}`);
  } catch (error) {
    state.saving = false;
    updateSaveState();
    handleSaveError(error, 'create');
  }
}

async function updatePrompt() {
  const draft = state.draft;
  if (draft.title.trim() === '') {
    setBanner({ tone: 'error', title: '还不能保存', text: '标题不能为空。', actions: [] });
    return;
  }
  const ref = { category: state.prompt.ref.category, slug: state.prompt.ref.slug };
  state.saving = true;
  setBanner(null);
  updateSaveState();
  try {
    const result = await api('/api/prompt', {
      method: 'PUT',
      body: { ref, expectedRevision: state.original.revision, document: buildDocument() },
    });
    state.saving = false;
    state.lastCategory = ref.category;
    await loadIndex();
    const data = await api(`/api/prompt?category=${encodeURIComponent(ref.category)}&slug=${encodeURIComponent(ref.slug)}`);
    applyPrompt(data.prompt);
    renderAll();
    toast(`已保存 · rev ${shortRev(result.revision)}`);
  } catch (error) {
    state.saving = false;
    updateSaveState();
    handleSaveError(error, 'update');
  }
}

async function saveCurrent() {
  if (state.saving || !state.draft) return;
  if (state.mode === 'new') return createPrompt();
  if (state.mode === 'edit' && isDirty()) return updatePrompt();
}

async function copyDraftBody() {
  if (!state.draft) return;
  const ok = await copyText(state.draft.body);
  toast(ok ? '已复制当前全文' : '复制失败 · 请手动选中复制', ok ? 'ok' : 'error');
}

async function reloadFromDisk() {
  if (!state.prompt) return;
  const ref = state.prompt.ref;
  try {
    const data = await api(`/api/prompt?category=${encodeURIComponent(ref.category)}&slug=${encodeURIComponent(ref.slug)}`);
    applyPrompt(data.prompt);
    renderAll();
    toast('已重新载入 · 磁盘版本');
  } catch (error) {
    if (error.code === 'NOT_FOUND') {
      await loadIndex();
      state.mode = 'overview';
      state.selectedKey = null;
      state.prompt = null;
      state.draft = null;
      state.original = null;
      state.mobileView = 'list';
      renderAll();
      toast('文件已不存在 · 已回到概览', 'error');
      return;
    }
    toast(`重新载入失败 · ${messageOf(error)}`, 'error');
  }
}

function showExternalChangeBanner(actualRevision) {
  if (!state.prompt) return;
  setBanner({
    tone: 'warn',
    title: '磁盘上的文件有更新',
    text: `${state.prompt.ref.category}/${state.prompt.ref.slug}.md 在外部被修改为 rev ${shortRev(actualRevision)}。你的修改还在，没有写入。`,
    actions: [
      { label: '重新载入磁盘版本', onClick: () => reloadFromDisk() },
      { label: '复制当前全文', onClick: () => copyDraftBody() },
    ],
  });
}

async function reloadSelectedFromDisk() {
  if (state.mode !== 'edit' || !state.prompt) return;
  const ref = state.prompt.ref;
  try {
    const data = await api(`/api/prompt?category=${encodeURIComponent(ref.category)}&slug=${encodeURIComponent(ref.slug)}`);
    if (!isDirty()) {
      applyPrompt(data.prompt);
    } else if (data.prompt.revision !== state.original.revision) {
      showExternalChangeBanner(data.prompt.revision);
    }
  } catch (error) {
    if (error.code === 'NOT_FOUND' && !isDirty()) {
      state.mode = 'overview';
      state.selectedKey = null;
      state.prompt = null;
      state.draft = null;
      state.original = null;
      state.mobileView = isNarrow() ? 'list' : state.mobileView;
    }
  }
}

/* ------------------------------------------------------------------ delete */

function openDeleteDialog() {
  if (state.mode !== 'edit' || !state.prompt || !state.draft) return;
  $('#delete-path').textContent = `${state.draft.category}/${state.draft.slug}.md · rev ${shortRev(state.original.revision)}`;
  $('#delete-status').textContent = '';
  $('#delete-confirm').disabled = false;
  openDialog($('#dlg-delete'));
  const cancel = $('#dlg-delete [data-close-dialog]');
  if (cancel) cancel.focus();
}

async function confirmDelete() {
  if (state.mode !== 'edit' || !state.prompt) return;
  const button = $('#delete-confirm');
  if (button.disabled) return;
  button.disabled = true;
  $('#delete-status').textContent = '正在删除…';
  const ref = state.prompt.ref;
  const pathText = `${ref.category}/${ref.slug}.md`;
  try {
    await api('/api/prompt', { method: 'DELETE', body: { ref, expectedRevision: state.original.revision } });
    closeDialog($('#dlg-delete'));
    state.mode = 'overview';
    state.selectedKey = null;
    state.prompt = null;
    state.draft = null;
    state.original = null;
    state.banner = null;
    state.mobileView = 'list';
    await loadIndex();
    renderAll();
    toast(`已删除 · ${pathText}`);
  } catch (error) {
    button.disabled = false;
    if (error.code === 'CONFLICT') $('#delete-status').textContent = '文件已在外部修改，未删除。重新载入确认后再试。';
    else if (error.code === 'NOT_FOUND') $('#delete-status').textContent = '文件已不存在，关闭后重新读取仓库即可。';
    else $('#delete-status').textContent = `删除失败 · ${messageOf(error)}`;
  }
}

/* --------------------------------------------------------------- properties */

function openPropsDialog() {
  if (!state.draft) return;
  const draft = state.draft;
  $('#props-path').textContent = state.mode === 'new' ? '新建提示词' : `${draft.category}/${draft.slug}.md`;
  $('#props-desc').value = draft.description;
  $('#props-tags').value = draft.tags.join(', ');
  $('#props-pinned').checked = draft.pinned === true;
  $('#props-note').textContent = state.mode === 'new'
    ? '分类与短名在编辑器上方填写，它们决定文件路径。'
    : `文件位置：${draft.category}/${draft.slug}.md，由分类与短名决定；保存不会移动文件。`;
  openDialog($('#dlg-props'));
  $('#props-desc').focus();
}

function applyProps(event) {
  event.preventDefault();
  if (!state.draft) return;
  state.draft.description = $('#props-desc').value.trim();
  state.draft.tags = parseTags($('#props-tags').value);
  state.draft.pinned = $('#props-pinned').checked === true;
  closeDialog($('#dlg-props'));
  renderTags(state.draft.tags);
  renderDesc();
  updateSaveState();
}

/* ---------------------------------------------------------------- variables */

function openVarsDialog() {
  if (!state.draft) return;
  state.vars = {
    step: 'fill',
    loading: true,
    title: state.draft.title.trim() || '未命名提示词',
    specs: [],
    occurrences: {},
    merged: [],
    values: {},
    result: null,
    busy: false,
    error: null,
    copied: false,
    copyFailed: false,
  };
  openDialog($('#dlg-vars'));
  renderVars();
  loadSpecs();
}

async function loadSpecs() {
  const vars = state.vars;
  if (!vars) return;
  vars.loading = true;
  vars.error = null;
  renderVars();
  try {
    const data = await api('/api/specs', {
      method: 'POST',
      body: { body: state.draft.body, variables: state.original?.variables ?? [] },
    });
    if (state.vars !== vars) return;
    vars.specs = data.specs;
    vars.occurrences = data.occurrences;
    vars.merged = data.specs.filter((spec) => (data.occurrences[spec.name] ?? 0) > 1).map((spec) => spec.name);
    vars.values = {};
    for (const spec of data.specs) vars.values[spec.name] = spec.defaultValue !== undefined ? spec.defaultValue : '';
    vars.loading = false;
    renderVars();
    setTimeout(() => {
      if (state.vars !== vars) return;
      const first = $('#vars-body .vfield input.is-missing') || $('#vars-body .vfield input');
      if (first) first.focus();
    }, 40);
  } catch (error) {
    if (state.vars !== vars) return;
    vars.loading = false;
    vars.error = messageOf(error);
    renderVars();
  }
}

function setVarsStatus(text, on) {
  $('#vars-dot').className = `dot${on ? '' : ' off'}`;
  $('#vars-status-text').textContent = text;
}

function mergeNote(name, count) {
  return h('div', { class: 'vnote' },
    h('span', { class: 'i-dot', 'aria-hidden': 'true', text: 'i' }),
    h('span', { text: `同名变量 {{${name}}} 在正文中出现 ${count} 次：只填一次，自动同步。` }),
  );
}

function fillResultText(container, body, resolved) {
  container.replaceChildren();
  for (const segment of buildSegments(body, resolved)) {
    if (segment.type === 'value') {
      if (segment.text === '') continue;
      const mark = document.createElement('mark');
      mark.className = 'val';
      mark.textContent = segment.text;
      mark.title = `{{${segment.name}}}`;
      container.append(mark);
    } else if (segment.text !== '') {
      container.append(document.createTextNode(segment.text));
    }
  }
}

function renderVars() {
  const vars = state.vars;
  if (!vars) return;
  $('#vars-sub').textContent = `· ${vars.title}`;
  const requiredCount = vars.specs.filter((spec) => spec.required !== false).length;
  $('#vars-meta').textContent = vars.loading && vars.specs.length === 0 ? '正在读取变量…' : `${vars.specs.length} 个变量 · ${requiredCount} 必填`;

  const body = $('#vars-body');
  body.replaceChildren();
  const cancelBtn = $('#vars-cancel');
  const backBtn = $('#vars-back');
  const submitBtn = $('#vars-submit');

  if (vars.loading) {
    body.append(h('p', { class: 'vars-empty', text: '正在读取变量…' }));
    cancelBtn.hidden = false;
    cancelBtn.textContent = '取消';
    backBtn.hidden = true;
    submitBtn.hidden = true;
    setVarsStatus('正在读取', false);
    return;
  }

  if (vars.error && vars.specs.length === 0) {
    body.append(h('p', { class: 'vars-empty' }, `读取变量失败：${vars.error} `, h('button', { type: 'button', class: 'link-btn', text: '重试', onclick: () => loadSpecs() })));
    cancelBtn.hidden = false;
    cancelBtn.textContent = '关闭';
    backBtn.hidden = true;
    submitBtn.hidden = true;
    setVarsStatus('读取失败', false);
    return;
  }

  if (vars.step === 'result' && vars.result) {
    for (const name of vars.merged) body.append(mergeNote(name, vars.occurrences[name]));
    const result = vars.result;
    const textEl = h('div', { class: 'result-text', id: 'result-text', tabindex: '0' });
    body.append(
      h('div', { class: 'result-block' },
        h('div', { class: 'result-head' },
          h('span', { text: `已填入模板 · ${vars.title}` }),
          h('span', { class: 'mono', text: result.replaced > 0 ? `${result.replaced} 个变量已替换 · ${formatCount(result.charCount)} 字` : `没有变量 · ${formatCount(result.charCount)} 字` }),
        ),
        textEl,
      ),
    );
    fillResultText(textEl, state.draft.body, result.resolved);
    body.append(h('p', { class: 'promise-line' }, h('span', { class: 'dot on' }), '只复制到剪贴板，不会自动发送，也不会改动仓库里的文件。'));
    if (vars.error) body.append(h('p', { class: 'dlg-warn', role: 'alert', text: vars.error }));

    cancelBtn.hidden = true;
    backBtn.hidden = false;
    submitBtn.hidden = false;
    submitBtn.disabled = false;
    submitBtn.textContent = '复制全文';
    if (vars.copied) setVarsStatus(`已复制 · 全文 ${formatCount(result.charCount)} 字`, true);
    else if (vars.copyFailed) setVarsStatus('复制失败 · 请选中全文手动复制', false);
    else setVarsStatus('可以复制', true);
    return;
  }

  // fill step
  cancelBtn.hidden = false;
  cancelBtn.textContent = '取消';
  backBtn.hidden = true;
  submitBtn.hidden = false;
  for (const name of vars.merged) body.append(mergeNote(name, vars.occurrences[name]));

  if (vars.specs.length === 0) {
    body.append(h('p', { class: 'vars-empty', text: '这条提示词没有变量，可以直接复制全文。' }));
    submitBtn.disabled = vars.busy;
    submitBtn.textContent = vars.busy ? '正在渲染…' : '复制全文';
    setVarsStatus('没有需要填写的变量', true);
    return;
  }

  const fields = h('div', { class: 'vfields' });
  vars.specs.forEach((spec, index) => fields.append(renderVarField(spec, index)));
  body.append(fields);
  if (vars.error) body.append(h('p', { class: 'dlg-warn', role: 'alert', text: vars.error }));
  updateVarsStatus();
}

function renderVarField(spec, index) {
  const vars = state.vars;
  const value = vars.values[spec.name] ?? '';
  const count = vars.occurrences[spec.name] ?? 0;
  const required = spec.required !== false;
  const hasDefault = spec.defaultValue !== undefined;
  const id = `var-field-${index}`;
  const inputClass = () => {
    const filled = input.value.trim() !== '';
    return `input${required && !filled ? ' is-missing' : filled ? ' is-filled' : ''}`;
  };
  const input = h('input', {
    id,
    class: `input${required && value.trim() === '' ? ' is-missing' : value.trim() !== '' ? ' is-filled' : ''}`,
    type: 'text',
    value,
    placeholder: required ? '待填写…' : hasDefault ? spec.defaultValue : '选填…',
    autocomplete: 'off',
    spellcheck: 'false',
    'data-var': spec.name,
  });
  input.addEventListener('input', () => {
    vars.values[spec.name] = input.value;
    input.className = inputClass();
    if (vars.error) {
      vars.error = null;
      const warn = $('#vars-body .dlg-warn');
      if (warn) warn.remove();
    }
    updateVarsStatus();
  });

  const hintBits = [];
  if (required) hintBits.push(h('span', { class: 'req', text: '必填' }));
  else if (hasDefault) hintBits.push(h('span', { text: `选填 · 默认 ${spec.name === 'DATE' ? '今天的 UTC 日期' : spec.defaultValue}` }));
  else hintBits.push(h('span', { text: '选填' }));
  if (count > 1) hintBits.push(h('span', { text: `· 同名出现 ${count} 次` }));

  const label = spec.label || spec.name;
  return h('div', { class: 'vfield' },
    h('div', { class: 'vfield-top' },
      h('label', { class: 'vfield-label', for: id }, label, spec.label && spec.label !== spec.name ? h('span', { class: 'vfield-name', text: `{{${spec.name}}}` }) : null),
      h('span', { class: 'vfield-hint' }, hintBits),
    ),
    input,
    spec.description ? h('p', { class: 'vfield-desc', text: spec.description }) : null,
  );
}

function updateVarsStatus() {
  const vars = state.vars;
  if (!vars) return;
  const total = vars.specs.length;
  const required = vars.specs.filter((spec) => spec.required !== false);
  const missing = required.filter((spec) => String(vars.values[spec.name] ?? '').trim() === '').length;
  const filled = vars.specs.filter((spec) => String(vars.values[spec.name] ?? '').trim() !== '').length;
  const submit = $('#vars-submit');
  if (missing > 0) setVarsStatus(`还有 ${missing} 项必填未填`, false);
  else setVarsStatus(`全部填好 · ${filled} / ${total} 已填${vars.merged.length > 0 ? ' · 同名变量已合并' : ''}`, true);
  submit.disabled = vars.busy || missing > 0;
  submit.textContent = vars.busy ? '正在渲染…' : total === 0 ? '复制全文' : '渲染并复制';
}

function selectResultText() {
  const el = $('#result-text');
  if (!el) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  el.focus();
}

async function copyResult() {
  const vars = state.vars;
  if (!vars || !vars.result) return;
  const ok = await copyText(vars.result.text);
  if (state.vars !== vars) return;
  vars.copied = ok;
  vars.copyFailed = !ok;
  const { charCount: count } = vars.result;
  if (ok) {
    setVarsStatus(`已复制 · 全文 ${formatCount(count)} 字`, true);
    toast(`已复制全文 · ${formatCount(count)} 字`);
  } else {
    setVarsStatus('复制失败 · 请选中全文手动复制', false);
    selectResultText();
    toast('复制失败 · 已选中全文，请按 Ctrl+C', 'error');
  }
}

async function submitRender() {
  const vars = state.vars;
  if (!vars || vars.busy) return;
  const values = {};
  for (const spec of vars.specs) values[spec.name] = String(vars.values[spec.name] ?? '');
  vars.busy = true;
  vars.error = null;
  updateVarsStatus();
  try {
    const data = await api('/api/render', {
      method: 'POST',
      body: { body: state.draft.body, variables: state.original?.variables ?? [], values },
    });
    if (state.vars !== vars) return;
    vars.result = data;
    vars.step = 'result';
    vars.busy = false;
    vars.copied = false;
    vars.copyFailed = false;
    renderVars();
    await copyResult();
  } catch (error) {
    if (state.vars !== vars) return;
    vars.busy = false;
    vars.error = error.code === 'VALIDATION_FAILED' ? issueText(error) : messageOf(error);
    renderVars();
    updateVarsStatus();
  }
}

function backToVarsForm() {
  const vars = state.vars;
  if (!vars) return;
  vars.step = 'fill';
  vars.copied = false;
  vars.copyFailed = false;
  vars.error = null;
  renderVars();
}

/* ------------------------------------------------------------------ import */

function openImportDialog() {
  state.importState = { text: '', fileName: '', preview: null, bundle: null, policy: 'skip', busy: false, error: null, result: null };
  openDialog($('#dlg-import'));
  renderImport();
  setTimeout(() => {
    const el = $('#import-text');
    if (el) el.focus();
  }, 40);
}

function importErrorText(error) {
  if (error.code === 'CONFLICT') return '仓库在预览后发生了变化，请重新预览。';
  if (error.code === 'VALIDATION_FAILED') return issueText(error);
  if (error.code === 'INVALID_INPUT') return `交换包格式不符：${error.message}`;
  return messageOf(error);
}

function importSetText(text, fileName) {
  const s = state.importState;
  if (!s) return;
  s.text = text;
  if (fileName !== undefined) s.fileName = fileName;
  s.preview = null;
  s.bundle = null;
  s.result = null;
  s.error = null;
  s.policy = 'skip';
  renderImport();
}

function chip(label, count, off) {
  return h('span', { class: `imp-chip${off ? ' is-off' : ''}` }, h('span', { text: label }), h('b', { text: String(count) }));
}

function pathOfRef(ref) {
  return `${ref.category}/${ref.slug}.md`;
}

function listGroup(title, paths) {
  if (!paths || paths.length === 0) return null;
  return h('div', { class: 'import-group' },
    h('h3', { text: title }),
    h('ul', null, paths.slice(0, 40).map((entry) => h('li', null, h('span', { class: 'imp-path', text: entry })))),
    paths.length > 40 ? h('p', { class: 'import-note', text: `…另有 ${paths.length - 40} 条` }) : null,
  );
}

function renderImport() {
  const s = state.importState;
  if (!s) return;
  const body = $('#import-body');
  const applyBtn = $('#import-apply-btn');
  const closeBtn = $('#import-close-btn');
  const setStatus = (text, on) => {
    $('#import-dot').className = `dot${on ? '' : ' off'}`;
    $('#import-status-text').textContent = text;
  };
  body.replaceChildren();

  if (s.result) {
    const r = s.result;
    const written = [...(r.imported ?? []), ...(r.overwritten ?? [])].map(pathOfRef);
    const writtenGroup = listGroup('已写入', written);
    body.append(h('div', { class: 'import-result' },
      h('div', { class: 'import-summary' },
        chip('新增', r.imported?.length ?? 0, (r.imported?.length ?? 0) === 0),
        chip('覆盖', r.overwritten?.length ?? 0, (r.overwritten?.length ?? 0) === 0),
        chip('跳过', r.skipped?.length ?? 0, (r.skipped?.length ?? 0) === 0),
      ),
      h('p', { class: 'import-note', text: '写入已完成，仓库已重新读取。' }),
      writtenGroup,
    ));
    applyBtn.hidden = true;
    closeBtn.textContent = '完成';
    setStatus('已写入仓库', true);
    return;
  }

  closeBtn.textContent = '关闭';

  const textarea = h('textarea', {
    class: 'input import-textarea',
    id: 'import-text',
    spellcheck: 'false',
    placeholder: '或把交换包 JSON 粘贴到这里…',
    'aria-label': '交换包 JSON',
  });
  textarea.value = s.text;
  textarea.addEventListener('input', () => {
    s.text = textarea.value;
  });

  const fileInput = h('input', { type: 'file', id: 'import-file', accept: '.json,application/json', hidden: true });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      importSetText(text, file.name);
    } catch {
      s.error = '读取文件失败，请重试或直接粘贴 JSON。';
      renderImport();
    }
  });

  body.append(h('div', { class: 'import-input' },
    h('div', { class: 'import-row' },
      h('label', { class: 'btn ghost sm file-btn' }, icon('upload'), '选择文件', fileInput),
      h('span', { class: 'file-name mono', text: s.fileName || '未选择文件' }),
    ),
    textarea,
    h('div', { class: 'import-row' },
      h('button', {
        type: 'button',
        class: 'btn primary sm',
        text: s.busy ? '正在预览…' : '预览导入',
        disabled: s.busy,
        onclick: () => {
          s.text = textarea.value;
          previewImport();
        },
      }),
      h('span', { class: 'file-name', text: '先预览，不会写入仓库。' }),
    ),
  ));

  if (s.error) body.append(h('p', { class: 'dlg-warn', role: 'alert', text: s.error }));

  const preview = s.preview;
  if (preview) {
    const invalid = preview.invalid ?? [];
    const additions = preview.additions ?? [];
    const duplicates = preview.duplicates ?? [];
    const conflicts = preview.conflicts ?? [];
    body.append(h('div', { class: 'import-summary' },
      chip('新增', additions.length, additions.length === 0),
      chip('重复', duplicates.length, duplicates.length === 0),
      chip('冲突', conflicts.length, conflicts.length === 0),
      chip('无效', invalid.length, invalid.length === 0),
    ));
    if (invalid.length > 0) {
      body.append(h('div', { class: 'import-group' },
        h('h3', { text: '无效条目' }),
        h('ul', null, invalid.slice(0, 20).map((issue) => h('li', null, h('span', { class: 'imp-path', text: issue.path ?? '—' }), h('span', { text: issue.message })))),
        h('p', { class: 'import-note', text: `导入包包含 ${invalid.length} 处错误，修正后才能导入；本次不会写入任何条目。` }),
      ));
    }
    const addGroup = listGroup('将新增', additions.map(pathOfRef));
    if (addGroup) body.append(addGroup);
    if (conflicts.length > 0) {
      const conflictGroup = listGroup('与仓库冲突', conflicts.map((item) => item.incomingPath ?? item.existingPath ?? pathOfRef(item.ref)));
      if (conflictGroup) body.append(conflictGroup);
      const skipRadio = h('input', { type: 'radio', name: 'import-policy', value: 'skip', checked: s.policy !== 'overwrite' });
      const overwriteRadio = h('input', { type: 'radio', name: 'import-policy', value: 'overwrite', checked: s.policy === 'overwrite' });
      const onPolicy = () => {
        s.policy = overwriteRadio.checked ? 'overwrite' : 'skip';
        renderImport();
      };
      skipRadio.addEventListener('change', onPolicy);
      overwriteRadio.addEventListener('change', onPolicy);
      body.append(h('fieldset', { class: 'import-policy' },
        h('legend', { text: `有 ${conflicts.length} 处同名文件，选择处理方式` }),
        h('label', { class: 'radio-row' }, skipRadio, h('span', { text: '跳过冲突（默认）：保留仓库里的现有文件' })),
        h('label', { class: 'radio-row' }, overwriteRadio, h('span', { text: '覆盖同名文件：以导入包为准，写入后 revision 会变化' })),
      ));
    }
    const dupGroup = listGroup('包内重复（将跳过）', duplicates.map(pathOfRef));
    if (dupGroup) body.append(dupGroup);
    if (invalid.length === 0) {
      body.append(h('p', { class: 'import-note', text: `预览基于仓库快照 rev ${shortRepoRev(preview.snapshotRevision)}；确认时会再次核对，快照变化则整次不写入。` }));
    }
  }

  const actionable = preview ? (preview.additions?.length ?? 0) + (s.policy === 'overwrite' ? preview.conflicts?.length ?? 0 : 0) : 0;
  const blockedByInvalid = preview ? (preview.invalid?.length ?? 0) > 0 : false;
  applyBtn.hidden = !preview || blockedByInvalid || actionable === 0;
  applyBtn.disabled = s.busy;
  applyBtn.textContent = s.busy ? '正在导入…' : `确认导入 ${actionable} 条`;

  if (s.busy) setStatus('处理中…', false);
  else if (preview) {
    if (blockedByInvalid) setStatus('包内有错误 · 不会写入', false);
    else if (actionable === 0) setStatus('没有需要写入的条目', false);
    else setStatus(`待确认 · 将写入 ${actionable} 条`, true);
  } else setStatus('等待选择文件或粘贴 JSON', false);
}

async function previewImport() {
  const s = state.importState;
  if (!s || s.busy) return;
  const raw = s.text;
  if (raw.trim() === '') {
    s.error = '请先选择文件，或把交换包 JSON 粘贴进来。';
    s.preview = null;
    renderImport();
    return;
  }
  let bundle;
  try {
    bundle = JSON.parse(raw);
  } catch (error) {
    s.error = `不是合法 JSON：${error.message}`;
    s.preview = null;
    s.bundle = null;
    renderImport();
    return;
  }
  s.busy = true;
  s.error = null;
  renderImport();
  try {
    const data = await api('/api/import/preview', { method: 'POST', body: { bundle } });
    if (state.importState !== s) return;
    s.busy = false;
    s.bundle = bundle;
    s.preview = data.preview;
    s.policy = 'skip';
    s.result = null;
    s.error = null;
    renderImport();
  } catch (error) {
    if (state.importState !== s) return;
    s.busy = false;
    s.preview = null;
    s.bundle = null;
    s.error = importErrorText(error);
    renderImport();
  }
}

async function applyImport() {
  const s = state.importState;
  if (!s || s.busy || !s.preview || !s.bundle) return;
  s.busy = true;
  s.error = null;
  renderImport();
  try {
    const data = await api('/api/import/apply', {
      method: 'POST',
      body: { bundle: s.bundle, preview: s.preview, conflictPolicy: s.policy },
    });
    if (state.importState !== s) return;
    s.busy = false;
    s.result = data.result;
    await loadIndex();
    await reloadSelectedFromDisk();
    if (state.importState === s) renderImport();
    renderAll();
    const r = data.result;
    toast(`导入完成 · 新增 ${r.imported.length} · 覆盖 ${r.overwritten.length} · 跳过 ${r.skipped.length}`);
  } catch (error) {
    if (state.importState !== s) return;
    s.busy = false;
    s.error = importErrorText(error);
    if (error.code === 'CONFLICT') {
      s.preview = null;
      s.bundle = null;
    }
    renderImport();
  }
}

/* ------------------------------------------------------------------ export */

async function exportJson() {
  try {
    const bundle = await api('/api/export');
    const exportedAt = typeof bundle.exportedAt === 'string' ? bundle.exportedAt : new Date().toISOString();
    const date = new Date(exportedAt);
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}`;
    const fileName = `fa-prompts-export-${stamp}.json`;
    const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast(`已导出 ${formatCount(bundle.prompts?.length ?? 0)} 条 · 文件已开始下载`);
  } catch (error) {
    toast(`导出失败 · ${messageOf(error)}`, 'error');
  }
}

/* -------------------------------------------------------------------- sync */

async function loadSync() {
  try {
    const data = await api('/api/sync');
    state.sync = data.sync;
    state.syncError = null;
  } catch (error) {
    state.sync = null;
    state.syncError = error;
  }
  renderSync();
}

function openSyncDialog() {
  openDialog($('#dlg-sync'));
  renderSyncDialog();
}

async function refreshSync() {
  await loadSync();
  renderSyncDialog();
  if (state.mode === 'overview') renderOverview();
}

function renderSyncDialog() {
  const body = $('#sync-body');
  if (!body) return;
  body.replaceChildren();
  const sync = state.sync;
  if (!sync) {
    body.append(h('p', { class: 'vars-empty', text: state.syncError ? `读取同步状态失败：${messageOf(state.syncError)}` : '正在读取同步状态…' }));
    return;
  }
  $('#sync-manifest-name').textContent = sync.manifestFile || '.fa-sync.json';
  if (sync.manifestError) body.append(h('p', { class: 'dlg-warn', role: 'alert', text: `同步记录不可读：${sync.manifestError}` }));

  if (sync.lastRun) {
    const run = sync.lastRun;
    const targetName = sync.targets.find((target) => target.id === run.target)?.name ?? run.target ?? '—';
    const modeText = run.dryRun ? '预览（dry-run）' : '写入（apply）';
    const statusText = run.status === 'ok' ? '完成' : run.status === 'conflict' ? '有冲突 · 已保留原文件' : run.status === 'error' ? '出错' : run.status ?? '—';
    body.append(h('div', { class: 'sync-last' },
      h('strong', { text: '最近一次同步' }), ` · ${targetName} · ${modeText} · ${statusText} · ${formatTime(run.finishedAt)}`,
      h('br'),
      `新建 ${run.counts.create} · 更新 ${run.counts.update} · 未变 ${run.counts.unchanged} · 移除 ${run.counts.remove} · 冲突 ${run.counts.conflict}`,
      run.error ? h('div', { text: `错误：${run.error}` }) : null,
    ));
  } else if (!sync.manifestError) {
    body.append(h('p', { class: 'dlg-lead', text: '仓库里还没有同步记录。在终端运行 fa sync all --apply（或指定某个目标，如 fa sync claude --apply）后，这里会显示七个目标的受管文件与最近一次结果。' }));
  }

  for (const target of sync.targets) {
    const text = syncRowText(target);
    const card = h('div', { class: 'sync-card' },
      h('div', { class: 'sync-card-head' },
        h('span', { class: `dot${syncDotOn(target) ? '' : ' off'}` }),
        h('strong', { text: target.name }),
        target.hint ? h('span', { class: 'mono', text: target.hint }) : null,
      ),
      h('p', { text }),
    );
    if (target.destinationRoot) {
      const dirText = target.destinationLabel || target.destinationRoot;
      const dirEl = h('p', { class: 'mono', text: `目录 ${dirText}` });
      dirEl.title = target.destinationRoot;
      card.append(dirEl);
    }
    if (target.state === 'synced') {
      card.append(h('p', { text: `受管文件 ${target.count} 个 · 更新于 ${formatTime(target.updatedAt)}` }));
      if (target.files.length > 0) {
        const items = target.files.slice(0, 12).map((file) => h('li', { text: file.display || file.path }));
        if (target.files.length > 12) items.push(h('li', { text: `…另有 ${target.files.length - 12} 个` }));
        card.append(h('ul', null, items));
      }
    } else if (target.state === 'idle') {
      card.append(h('p', { text: `在终端运行 fa sync ${target.id} --apply 后点击「刷新状态」。` }));
    } else if (target.state === 'detected') {
      card.append(h('p', { text: '目录里已有目标文件，但还没有 FA 同步记录；先运行 fa sync 预览，再决定是否写入。' }));
    } else if (target.state === 'blocked') {
      card.append(h('p', { text: '目标目录是链接或联接，Studio 与同步都不会跟随。' }));
    } else if (target.state === 'error') {
      card.append(h('p', { text: '同步记录不可读；检查仓库根 .fa-sync.json 后点击「刷新状态」。' }));
    }
    if (target.id === 'skill') {
      card.append(h('p', { text: '只导出标签里带 skill 的提示词；名称全小写，中文分类与短名按拼音首字母转写。' }));
    }
    if (target.id === 'openwebui' && target.state !== 'synced') {
      card.append(h('p', { text: '导出为 JSON 文件，用于在 Open WebUI 中手动导入。' }));
    }
    if (target.id === 'gemini' && target.state !== 'synced') {
      card.append(h('p', { text: '中文分类与短名会按拼音首字母转成 ASCII 命令名。' }));
    }
    body.append(card);
  }

  if (sync.mcp) {
    const mcp = sync.mcp;
    body.append(h('p', { class: 'import-note', text: mcp.available
      ? `MCP Prompts 不是同步目标：检测到 @fa-prompts/mcp${mcp.version ? ` v${mcp.version}` : ''} 包（${mcp.hint}），由客户端按需以 stdio 启动，本次未检测其运行状态，也无需同步。`
      : 'MCP Prompts 不是同步目标，本次未检测到 @fa-prompts/mcp 包。' }));
  }
  body.append(h('p', { class: 'import-note', text: 'Studio 只读取仓库根 .fa-sync.json 与上述目录，不会写入或删除任何客户端文件。同步由命令行执行：fa sync all --apply。' }));
}

/* ------------------------------------------------------------------- data */

async function loadIndex() {
  const data = await api('/api/index');
  state.version = data.app.version;
  state.prefix = data.app.prefix;
  state.repo = data.repo;
  state.categories = data.categories;
  state.prompts = data.prompts;
  state.issues = data.issues ?? [];
  state.repoOk = data.ok;
  if (state.scope !== 'all' && !state.categories.some((category) => category.name === state.scope)) state.scope = 'all';
  await loadSync();
}

async function refreshAll() {
  try {
    await loadIndex();
    if (state.mode === 'edit' && state.prompt) await reloadSelectedFromDisk();
    renderAll();
    toast('已重新读取仓库');
  } catch (error) {
    toast(`读取失败 · ${messageOf(error)}`, 'error');
  }
}

/* ----------------------------------------------------------------- events */

function onGlobalKeydown(event) {
  const mod = event.ctrlKey || event.metaKey;
  const key = (event.key || '').toLowerCase();
  const openDialogEl = document.querySelector('dialog[open]');

  if (mod && key === 's') {
    if (openDialogEl) return;
    if (state.mode === 'edit' || state.mode === 'new') {
      event.preventDefault();
      saveCurrent();
    }
    return;
  }
  if (mod && key === 'k') {
    if (openDialogEl) return;
    event.preventDefault();
    focusSearch();
    return;
  }
  if (key === '/' && !mod && !event.altKey) {
    const target = event.target;
    const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
    const editable = tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable);
    if (editable || openDialogEl) return;
    const input = $('#search-input');
    if (input.offsetParent !== null) {
      event.preventDefault();
      focusSearch();
    }
    return;
  }
  if (event.key === 'Escape' && state.drawerOpen) {
    setDrawer(false);
    const menu = $('#menu-btn');
    if (menu && menu.offsetParent !== null) menu.focus();
  }
}

function bindEvents() {
  $('#theme-toggle').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  // search
  const searchInput = $('#search-input');
  searchInput.addEventListener('input', onSearchInput);
  searchInput.addEventListener('keydown', onSearchKeydown);
  $('#search-clear').addEventListener('click', clearSearch);
  $('#refresh-btn').addEventListener('click', refreshAll);
  $('#scope-clear-btn').addEventListener('click', () => setScope('all'));

  // sidebar & navigation
  $('#brand-btn').addEventListener('click', () => openOverview());
  $('#menu-btn').addEventListener('click', () => setDrawer(!state.drawerOpen));
  $('#scrim').addEventListener('click', () => setDrawer(false));
  $('#back-btn').addEventListener('click', () => {
    state.mobileView = 'list';
    state.drawerOpen = false;
    renderWorkspace();
  });
  $('#sync-detail-btn').addEventListener('click', openSyncDialog);
  $('#sync-refresh-btn').addEventListener('click', refreshSync);

  // primary actions
  for (const id of ['#new-btn', '#ov-new-btn', '#empty-new-btn']) $(id).addEventListener('click', startNew);
  for (const id of ['#import-btn', '#ov-import-btn', '#empty-import-btn']) $(id).addEventListener('click', openImportDialog);
  $('#export-btn').addEventListener('click', exportJson);
  for (const id of ['#ov-structure-btn', '#empty-structure-btn']) {
    $(id).addEventListener('click', () => openDialog($('#dlg-structure')));
  }

  // editor fields
  $('#title-input').addEventListener('input', (event) => {
    if (!state.draft) return;
    state.draft.title = event.target.value;
    updateSaveState();
  });
  $('#body-input').addEventListener('input', (event) => {
    if (!state.draft) return;
    state.draft.body = event.target.value;
    refreshEditorMeta();
  });
  $('#body-input').addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    event.preventDefault();
    const area = event.target;
    area.setRangeText('  ', area.selectionStart, area.selectionEnd, 'end');
    if (state.draft) {
      state.draft.body = area.value;
      refreshEditorMeta();
    }
  });
  $('#new-cat').addEventListener('input', (event) => {
    if (!state.draft) return;
    state.draft.category = event.target.value;
    refreshEditorMeta();
  });
  $('#new-slug').addEventListener('input', (event) => {
    if (!state.draft) return;
    state.draft.slug = event.target.value;
    refreshEditorMeta();
  });
  for (const button of $$('.seg-btn')) button.addEventListener('click', () => setPane(button.dataset.pane));

  $('#save-btn').addEventListener('click', saveCurrent);
  $('#delete-btn').addEventListener('click', openDeleteDialog);
  $('#cancel-new-btn').addEventListener('click', () => openOverview());
  $('#delete-confirm').addEventListener('click', confirmDelete);
  $('#props-btn').addEventListener('click', openPropsDialog);
  $('#props-form').addEventListener('submit', applyProps);

  // variables dialog
  $('#vars-btn').addEventListener('click', openVarsDialog);
  $('#vars-cancel').addEventListener('click', () => closeDialog($('#dlg-vars')));
  $('#vars-back').addEventListener('click', backToVarsForm);
  $('#vars-submit').addEventListener('click', () => {
    const vars = state.vars;
    if (!vars) return;
    if (vars.step === 'result') copyResult();
    else submitRender();
  });

  // import dialog
  $('#import-apply-btn').addEventListener('click', applyImport);
  $('#import-close-btn').addEventListener('click', () => closeDialog($('#dlg-import')));

  // generic dialog behaviours
  for (const button of $$('[data-close-dialog]')) {
    button.addEventListener('click', () => {
      const dialog = button.closest('dialog');
      if (dialog) closeDialog(dialog);
    });
  }
  for (const dialog of $$('dialog.dlg')) {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closeDialog(dialog);
    });
  }
  $('#dlg-vars').addEventListener('close', () => {
    state.vars = null;
  });
  $('#dlg-import').addEventListener('close', () => {
    state.importState = null;
  });

  document.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('beforeunload', (event) => {
    if (isDirty()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  window.addEventListener('resize', () => {
    if (!isNarrow() && state.drawerOpen) setDrawer(false);
  });
}

/* ------------------------------------------------------------------- boot */

function fatalState(error) {
  const app = $('#app');
  app.dataset.mode = 'overview';
  $('#overview').hidden = false;
  $('#empty-guide').hidden = true;
  $('#editor-view').hidden = true;
  const lead = $('.ov-lead');
  if (lead) lead.textContent = `读取仓库失败：${messageOf(error)}。请确认 Studio 进程仍在运行，然后刷新页面。`;
  const list = $('#ov-list');
  list.replaceChildren(h('li', null, h('p', { class: 'side-empty', text: `无法读取仓库：${messageOf(error)}` })));
}

function detectPlatform() {
  const platform = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
  $('#search-kbd').textContent = /Mac|iPhone|iPad|iPod/.test(platform) ? '⌘K' : 'Ctrl K';
}

function resetPane() {
  let saved = null;
  try {
    saved = localStorage.getItem('fa-studio-pane');
  } catch {
    saved = null;
  }
  state.pane = ['edit', 'preview', 'split'].includes(saved) ? saved : 'split';
  syncPane();
}

async function boot() {
  initTheme();
  detectPlatform();
  resetPane();
  bindEvents();
  updateSearchUi();
  try {
    await loadIndex();
    if (state.prompts.length === 0) state.mode = 'overview';
    renderAll();
  } catch (error) {
    fatalState(error);
  }
  document.documentElement.dataset.ready = '1';
}

boot();
