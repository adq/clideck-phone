const test = require('node:test');
const assert = require('node:assert/strict');
const { Hub } = require('../phone/lib/hub');
const { tempStore, fakeApi, manualTimers } = require('./helpers');

async function setup(options = {}) {
  const api = fakeApi(options);
  const { store } = tempStore(options.seed);
  const timers = manualTimers();
  let clock = 1_000_000;
  const changes = [], attention = [];
  const hub = new Hub(api, { store, timers, now: () => clock,
    onChange: (kind, data) => changes.push([kind, data]), onAttention: (kind, data) => attention.push([kind, data]) });
  await hub.start();
  return { api, store, timers, hub, changes, attention, tick: ms => { clock += ms; } };
}

const menu = (sessionId, context = 'Allow Bash(rm -rf build)?') => ({ type: 'menu', sessionId, context,
  choices: [{ value: '1', label: 'Yes', selected: true }, { value: '2', label: 'No' }] });

test('lists sessions with project names, status and the last message', async () => {
  const { hub } = await setup();
  const list = hub.list();
  assert.equal(list.length, 3);
  const claude = list.find(row => row.id === 's-claude');
  assert.equal(claude.project.name, 'App');
  assert.equal(claude.status, 'unknown');
  assert.deepEqual(claude.last, { role: 'agent', text: 'hello there' });
  assert.equal(list.find(row => row.id === 's-open').project.name, 'site');
  assert.equal(list.find(row => row.id === 's-dorm').status, 'stopped');
});

test('status and menu events drive needs-you and raise attention once per prompt', async () => {
  const { hub, attention } = await setup();
  hub.event({ type: 'status', sessionId: 's-claude', state: 'working' });
  assert.equal(hub.get('s-claude').status, 'working');
  hub.event(menu('s-claude'));
  hub.event(menu('s-claude'));
  const row = hub.get('s-claude');
  assert.equal(row.status, 'needs-you');
  assert.equal(row.prompt.answerable, true);
  assert.equal(attention.filter(([kind]) => kind === 'prompt').length, 1);
  hub.event({ type: 'menu', sessionId: 's-claude', choices: [] });
  assert.equal(hub.get('s-claude').prompt, null);
});

test('choose types the number only for the prompt that is still showing', async () => {
  const { hub, api } = await setup();
  hub.event(menu('s-claude'));
  const first = hub.get('s-claude').prompt.id;
  // A different prompt replaces it before the tap arrives.
  hub.event(menu('s-claude', 'Allow Write(src/app.js)?'));
  const stale = await hub.choose('s-claude', first, '1');
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'changed');
  assert.equal(api.calls.filter(([name]) => name === 'writeInput').length, 0);

  const current = hub.get('s-claude').prompt.id;
  assert.equal((await hub.choose('s-claude', current, '3')).code, 'invalid');
  const ok = await hub.choose('s-claude', current, '2');
  assert.equal(ok.ok, true);
  assert.deepEqual(api.calls.filter(([name]) => name === 'writeInput'), [['writeInput', 's-claude', '2']]);
  // A second tap on the same prompt does nothing.
  const again = await hub.choose('s-claude', current, '2');
  assert.equal(again.ok, false);
  assert.equal(api.calls.filter(([name]) => name === 'writeInput').length, 1);
});

test('a prompt answered at the desk is refused on the phone', async () => {
  const { hub, api } = await setup();
  hub.event(menu('s-claude'));
  const id = hub.get('s-claude').prompt.id;
  hub.event({ type: 'menu', sessionId: 's-claude', choices: [] });
  const result = await hub.choose('s-claude', id, '1');
  assert.equal(result.code, 'changed');
  assert.equal(api.calls.some(([name]) => name === 'writeInput'), false);
});

test('OpenCode approvals stay at the desk until the setting is on', async () => {
  const { hub, api } = await setup();
  hub.event(menu('s-open'));
  const id = hub.get('s-open').prompt.id;
  assert.equal(hub.get('s-open').prompt.answerable, false);
  assert.equal((await hub.choose('s-open', id, '1')).code, 'desk');
  api.settings['opencode-approvals'] = true;
  assert.equal((await hub.choose('s-open', id, '1')).ok, true);
});

test('Claude prompts use submitRequest, retry while busy with the same ID, and finish on the owned reply', async () => {
  const { hub, api, timers, tick } = await setup();
  api.submitResults.push({ state: 'waiting', message: 'busy' }, { state: 'sent', message: '' });
  const request = hub.submit('s-claude', 'req-00000001', 'run the tests');
  assert.equal(request.state, 'queued');
  await timers.flush();
  assert.equal(hub.get('s-claude').request.state, 'queued');
  tick(5000);
  await timers.flush();
  const submits = api.calls.filter(([name]) => name === 'submitRequest');
  assert.equal(submits.length, 2);
  assert.deepEqual(submits[1], ['submitRequest', 's-claude', 'req-00000001', 'run the tests', { resume: true }]);
  assert.equal(hub.get('s-claude').request.state, 'sent');

  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'turn.started', sessionId: 's-claude', requestId: 'req-00000001' });
  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'agent.update', sessionId: 's-claude', requestId: 'req-00000001', text: 'Running…' });
  assert.equal(hub.get('s-claude').draft.text, 'Running…');
  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'agent.final', sessionId: 's-claude', requestId: 'req-00000001', text: 'All green' });
  assert.equal(hub.get('s-claude').request.state, 'done');
  assert.equal(hub.get('s-claude').draft, null);
  assert.ok(api.calls.some(([name, id]) => name === 'releaseRequest' && id === 'req-00000001'));
});

test('the same request ID never sends twice and cannot be reused for other text', async () => {
  const { hub, api, timers } = await setup();
  hub.submit('s-claude', 'req-00000002', 'hello');
  await timers.flush();
  const again = hub.submit('s-claude', 'req-00000002', 'hello');
  await timers.flush();
  assert.equal(again.state, 'sent');
  assert.equal(api.calls.filter(([name]) => name === 'submitRequest').length, 1);
  assert.throws(() => hub.submit('s-claude', 'req-00000002', 'different'), /different prompt/);
});

test('OpenCode prompts use sendPrompt; busy is retried, unconfirmed is never resent', async () => {
  const { hub, api, timers, tick } = await setup();
  api.sendPromptResults.push(Error('Session is unavailable (busy).'), Error('Prompt submission could not be confirmed. Check the session before retrying.'));
  hub.submit('s-open', 'req-00000003', 'build it');
  await timers.flush();
  assert.equal(hub.get('s-open').request.state, 'queued');
  tick(5000);
  await timers.flush();
  const row = hub.get('s-open').request;
  assert.equal(row.state, 'uncertain');
  assert.equal(row.clearable, true);
  tick(60_000);
  await timers.flush();
  assert.equal(api.calls.filter(([name]) => name === 'sendPrompt').length, 2);
  assert.throws(() => hub.submit('s-open', 'req-00000004', 'again'), /still waiting/);
  hub.clear('req-00000003');
  assert.equal(hub.get('s-open').request.state, 'done');
});

test('a queued prompt gives up after 10 minutes without sending', async () => {
  const { hub, api, timers, tick } = await setup();
  for (let i = 0; i < 200; i++) api.submitResults.push({ state: 'waiting', message: 'busy' });
  hub.submit('s-claude', 'req-00000005', 'later');
  for (let i = 0; i < 125; i++) { await timers.flush(); tick(5000); }
  await timers.flush();
  assert.equal(hub.get('s-claude').request.state, 'failed');
});

test('requests interrupted by a restart become unconfirmed, finished receipts are released', async () => {
  const seed = { requests: [
    { id: 'req-sending1', sessionId: 's-open', text: 'x', mode: 'prompt', state: 'sending', message: '', at: 1, nextAt: 1 },
    { id: 'req-working1', sessionId: 's-claude', text: 'y', mode: 'receipt', state: 'working', message: '', at: 1, nextAt: 1 },
  ] };
  const api = fakeApi();
  api.receipts = [{ id: 'req-working1', sessionId: 's-claude', state: 'complete', message: 'Engine restarted before a reply was captured.' }];
  const { store } = tempStore(seed);
  const hub = new Hub(api, { store, timers: manualTimers() });
  await hub.start();
  assert.equal(store.value.requests.find(row => row.id === 'req-sending1').state, 'uncertain');
  assert.equal(store.value.requests.find(row => row.id === 'req-working1').state, 'done');
  assert.ok(api.calls.some(([name, id]) => name === 'releaseRequest' && id === 'req-working1'));
});

test('replies owned by other plugins are ignored', async () => {
  const { hub } = await setup();
  hub.submit('s-claude', 'req-00000006', 'hi');
  hub.event({ type: 'session.reply', origin: 'plugin:telegram', phase: 'agent.final', sessionId: 's-claude', requestId: 'req-00000006', text: 'x' });
  assert.notEqual(hub.get('s-claude').request.state, 'done');
});

test('refresh drops deleted sessions and marks stopped ones', async () => {
  const { hub, api, changes } = await setup();
  hub.event(menu('s-claude'));
  api.sessions = api.sessions.filter(row => row.sessionId !== 's-open').map(row => row.sessionId === 's-claude' ? { ...row, live: false } : row);
  await hub.refresh();
  assert.equal(hub.get('s-open'), null);
  assert.ok(changes.some(([kind, data]) => kind === 'removed' && data.id === 's-open'));
  assert.equal(hub.get('s-claude').status, 'stopped');
  assert.equal(hub.get('s-claude').prompt, null);
});
