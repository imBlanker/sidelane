const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);

const send = (msg) => chrome.runtime.sendMessage(msg);
/** Notes typed per agent while the user holds control (kept across re-renders). */
const notes = new Map();

function agentCard(d) {
  const human = d.control === 'human';
  const card = el('div', 'agent');
  const head = el('div', 'agentHead');
  head.append(el('span', 'agentName', d.label), el('span', 'pill ' + (human ? 'human' : 'ok'), t(human ? 'controlHumanShort' : 'controlAgentShort')));
  card.append(head);
  let note = null;
  if (human) {
    note = el('textarea');
    note.rows = 2;
    note.placeholder = t('notePlaceholder');
    note.value = notes.get(d.id) || '';
    note.oninput = () => notes.set(d.id, note.value);
    card.append(note);
  }
  const row = el('div', 'row');
  const toggle = el('button', human ? 'primary' : 'human', t(human ? 'handBack' : 'takeOver'));
  toggle.onclick = async () => {
    await send({ type: 'control.set', domain: d.id, control: human ? 'agent' : 'human', note: note ? note.value.trim() : '' });
    notes.delete(d.id);
    if (human) window.close();
  };
  const show = el('button', '', t('showAgentWindow'));
  show.onclick = () => send({ type: 'showAgentWindow', domain: d.id });
  row.append(toggle, show);
  card.append(row);
  return card;
}

function questionCard(text, ctx, buttons) {
  const card = el('div', 'card');
  card.append(el('div', 'msg', text));
  if (ctx) card.append(el('div', 'ctx', ctx));
  const row = el('div', 'row');
  for (const [label, cls, fn] of buttons) {
    const b = el('button', cls, label);
    b.onclick = fn;
    row.append(b);
  }
  card.append(row);
  return card;
}

async function render() {
  const [{ port, token, paused }, { conn, pending = [], handoffs = [], domains = {} }] = await Promise.all([
    chrome.storage.local.get(['port', 'token', 'paused']),
    chrome.storage.session.get(['conn', 'pending', 'handoffs', 'domains']),
  ]);
  const list = Object.values(domains);

  // One switch per agent session (its agent window + the popups it spawned).
  const box = $('agents');
  if (!box.contains(document.activeElement)) {
    box.replaceChildren(...(list.length ? list.map(agentCard) : [el('div', 'hint', t('noAgents'))]));
  }

  $('handoffSection').hidden = handoffs.length === 0;
  $('handoffs').replaceChildren(
    ...handoffs.map((h) =>
      questionCard(h.reason, h.label, [
        [t('takeOver'), 'human', () => send({ type: 'handoff.accept', id: h.id })],
        [t('later'), '', () => send({ type: 'handoff.dismiss', id: h.id })],
      ]),
    ),
  );

  $('pendingSection').hidden = pending.length === 0;
  $('pending').replaceChildren(
    ...pending.map((req) =>
      questionCard(
        `${t('action_' + req.action) || req.action} ${req.target || ''}`.trim() + (req.reason ? `\n${t('reasonLabel')}: ${req.reason}` : ''),
        `${req.label || ''}\n${req.url || ''}\n${req.why || ''}`.trim(),
        [
          [t('allow'), 'primary', () => send({ type: 'confirm.respond', id: req.id, approved: true })],
          [t('deny'), '', () => send({ type: 'confirm.respond', id: req.id, approved: false })],
        ],
      ),
    ),
  );

  const st = $('status');
  const status = paused ? 'paused' : conn?.status || (token ? 'disconnected' : 'unpaired');
  const key =
    {
      connected: 'statusConnected',
      disconnected: 'statusDisconnected',
      unpaired: 'statusUnpaired',
      unauthorized: 'statusUnauthorized',
      outdated: 'statusOutdated',
      paused: 'statusPaused',
    }[status] || 'statusDisconnected';
  st.textContent = t(key);
  st.className = 'status ' + (status === 'connected' ? 'ok' : status === 'unauthorized' || status === 'outdated' ? 'bad' : '');

  $('pauseBtn').textContent = paused ? t('resume') : t('pause');
  $('pauseBtn').className = paused ? 'primary' : 'danger';

  if (document.activeElement !== $('port')) $('port').value = port || 47821;
  if (document.activeElement !== $('token')) $('token').value = token || '';
}

$('saveBtn').onclick = async () => {
  const port = Number($('port').value) || 47821;
  const token = $('token').value.trim();
  await chrome.storage.local.set({ port, token });
  await render();
};
$('reconnectBtn').onclick = () => send({ type: 'reconnect' });
chrome.commands.getAll().then((cmds) => {
  const c = cmds.find((x) => x.name === 'toggle-control');
  $('shortcutHint').textContent = c && c.shortcut ? `${t('cmdToggle')}: ${c.shortcut}` : '';
});
$('pauseBtn').onclick = async () => {
  const { paused } = await chrome.storage.local.get('paused');
  await chrome.storage.local.set({ paused: !paused });
};

chrome.storage.onChanged.addListener(() => void render());
void render();
