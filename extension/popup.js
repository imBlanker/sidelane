const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;
const $ = (id) => document.getElementById(id);

for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);

async function render() {
  const [{ port, token, paused }, { conn, pending = [], handoffs = [], control }] = await Promise.all([
    chrome.storage.local.get(['port', 'token', 'paused']),
    chrome.storage.session.get(['conn', 'pending', 'handoffs', 'control']),
  ]);

  // One switch for the whole control domain (agent window + popups it spawned).
  const human = control === 'human';
  $('controlState').textContent = t(human ? 'controlHuman' : 'controlAgent');
  $('controlState').className = 'status ' + (human ? 'human' : 'ok');
  $('controlBtn').textContent = t(human ? 'handBack' : 'takeOver');
  $('controlBtn').className = 'big ' + (human ? 'primary' : 'human');
  $('note').hidden = !human;

  $('handoffSection').hidden = handoffs.length === 0 || human;
  const hbox = $('handoffs');
  hbox.replaceChildren();
  for (const h of handoffs) {
    const card = document.createElement('div');
    card.className = 'card';
    const msg = document.createElement('div');
    msg.className = 'msg';
    msg.textContent = h.reason;
    const row = document.createElement('div');
    row.className = 'row';
    const take = document.createElement('button');
    take.className = 'human';
    take.textContent = t('takeOver');
    take.onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'handoff.dismiss', id: h.id });
      await chrome.runtime.sendMessage({ type: 'control.set', control: 'human' });
    };
    const later = document.createElement('button');
    later.textContent = t('later');
    later.onclick = () => chrome.runtime.sendMessage({ type: 'handoff.dismiss', id: h.id });
    row.append(take, later);
    card.append(msg, row);
    hbox.append(card);
  }

  const st = $('status');
  const status = paused ? 'paused' : conn?.status || (token ? 'disconnected' : 'unpaired');
  const key = {
    connected: 'statusConnected',
    disconnected: 'statusDisconnected',
    unpaired: 'statusUnpaired',
    unauthorized: 'statusUnauthorized',
    paused: 'statusPaused',
  }[status] || 'statusDisconnected';
  st.textContent = t(key);
  st.className = 'status ' + (status === 'connected' ? 'ok' : status === 'unauthorized' ? 'bad' : '');

  $('pauseBtn').textContent = paused ? t('resume') : t('pause');
  $('pauseBtn').className = paused ? 'primary' : 'danger';

  if (document.activeElement !== $('port')) $('port').value = port || 47821;
  if (document.activeElement !== $('token')) $('token').value = token || '';

  $('pendingSection').hidden = pending.length === 0;
  const box = $('pending');
  box.replaceChildren();
  for (const req of pending) {
    const card = document.createElement('div');
    card.className = 'card';
    const msg = document.createElement('div');
    msg.className = 'msg';
    msg.textContent = `${t('action_' + req.action) || req.action} ${req.target || ''}`.trim() + (req.reason ? `\n${t('reasonLabel')}: ${req.reason}` : '');
    const ctx = document.createElement('div');
    ctx.className = 'ctx';
    ctx.textContent = `${req.url || ''}\n${req.why || ''}`;
    const row = document.createElement('div');
    row.className = 'row';
    const allow = document.createElement('button');
    allow.className = 'primary';
    allow.textContent = t('allow');
    allow.onclick = () => chrome.runtime.sendMessage({ type: 'confirm.respond', id: req.id, approved: true });
    const deny = document.createElement('button');
    deny.textContent = t('deny');
    deny.onclick = () => chrome.runtime.sendMessage({ type: 'confirm.respond', id: req.id, approved: false });
    row.append(allow, deny);
    card.append(msg, ctx, row);
    box.append(card);
  }
}

$('saveBtn').onclick = async () => {
  const port = Number($('port').value) || 47821;
  const token = $('token').value.trim();
  await chrome.storage.local.set({ port, token });
  await render();
};
$('reconnectBtn').onclick = () => chrome.runtime.sendMessage({ type: 'reconnect' });
$('note').placeholder = t('notePlaceholder');
$('controlBtn').onclick = async () => {
  const { control } = await chrome.storage.session.get('control');
  const next = control === 'human' ? 'agent' : 'human';
  await chrome.runtime.sendMessage({ type: 'control.set', control: next, note: $('note').value.trim() });
  $('note').value = '';
  if (next === 'agent') window.close();
};
chrome.commands.getAll().then((cmds) => {
  const c = cmds.find((x) => x.name === 'toggle-control');
  $('shortcutHint').textContent = c && c.shortcut ? `${t('cmdToggle')}: ${c.shortcut}` : '';
});
$('pauseBtn').onclick = async () => {
  const { paused } = await chrome.storage.local.get('paused');
  await chrome.storage.local.set({ paused: !paused });
};
$('showBtn').onclick = () => chrome.runtime.sendMessage({ type: 'showAgentWindow' });

chrome.storage.onChanged.addListener(() => void render());
void render();
