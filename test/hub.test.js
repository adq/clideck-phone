const test = require('node:test');
const assert = require('node:assert/strict');
const { Hub, hideNotices, readyForInput } = require('../phone/lib/hub');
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
  // Claude Code's in-progress text is read off the screen, so it is not shown.
  assert.equal(hub.get('s-claude').draft, null);
  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'agent.final', sessionId: 's-claude', requestId: 'req-00000001', text: 'All green' });
  assert.equal(hub.get('s-claude').request.state, 'done');
  assert.equal(hub.get('s-claude').draft, null);
  // CliDeck follows every agent.final with turn.ended; it must not overwrite the outcome.
  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'turn.ended', sessionId: 's-claude', requestId: 'req-00000001', reason: 'The turn ended without a text reply.' });
  assert.equal(hub.get('s-claude').request.state, 'done');
  assert.equal(hub.get('s-claude').request.message, '');
  assert.equal(api.calls.filter(([name, id]) => name === 'releaseRequest' && id === 'req-00000001').length, 1);
});

test('Codex in-progress replies still show as a draft', async () => {
  const sessions = [{ sessionId: 's-codex', provider: 'codex', name: 'Codex one', cwd: '/home/u/app', live: true, projectId: 'p1' }];
  const { hub, timers, changes } = await setup({ api: { sessions } });
  hub.submit('s-codex', 'req-00000009', 'tidy up');
  await timers.flush();
  assert.equal(hub.get('s-codex').request.state, 'sent');
  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'agent.update', sessionId: 's-codex', requestId: 'req-00000009', text: 'Thinking it over' });
  assert.equal(hub.get('s-codex').draft.text, 'Thinking it over');
  assert.ok(changes.some(([kind, data]) => kind === 'draft' && data.text === 'Thinking it over'));
});

test('a turn that ends with no reply says so', async () => {
  const { hub, timers } = await setup();
  hub.submit('s-claude', 'req-00000003', 'do nothing');
  await timers.flush();
  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'turn.started', sessionId: 's-claude', requestId: 'req-00000003' });
  hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'turn.ended', sessionId: 's-claude', requestId: 'req-00000003', reason: 'The turn ended without a text reply.' });
  assert.equal(hub.get('s-claude').request.state, 'done');
  assert.equal(hub.get('s-claude').request.message, 'The turn ended without a text reply.');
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

test('a repeat report of the menu just answered does not create a new prompt', async () => {
  const { hub, api, attention } = await setup();
  hub.event(menu('s-claude'));
  const id = hub.get('s-claude').prompt.id;
  assert.equal((await hub.choose('s-claude', id, '1')).ok, true);
  hub.event(menu('s-claude'));
  assert.equal(hub.get('s-claude').prompt, null);
  assert.equal(attention.filter(([kind]) => kind === 'prompt').length, 1);
  // Once the menu goes away, the same text is a genuinely new prompt.
  hub.event({ type: 'menu', sessionId: 's-claude', choices: [] });
  hub.event(menu('s-claude'));
  assert.ok(hub.get('s-claude').prompt);
  assert.equal(api.calls.filter(([name]) => name === 'writeInput').length, 1);
});

test('terminal control characters are removed from prompts', async () => {
  const { hub, api, timers } = await setup();
  hub.submit('s-open', 'req-ctrl0001', 'hello\x1b[201~\x031\r\nnext\tline');
  await timers.flush();
  assert.deepEqual(api.calls.find(([name]) => name === 'sendPrompt'), ['sendPrompt', 's-open', 'hello[201~1\nnext\tline']);
});

test('a retry of a pruned request is recognised and not sent again', async () => {
  const { hub, api, timers, store } = await setup();
  hub.submit('s-claude', 'req-old00001', 'first');
  await timers.flush();
  store.value.requests = [];
  const again = hub.submit('s-claude', 'req-old00001', 'first');
  assert.equal(again.state, 'done');
  assert.throws(() => hub.submit('s-claude', 'req-old00001', 'other'), /different prompt/);
  await timers.flush();
  assert.equal(api.calls.filter(([name]) => name === 'submitRequest').length, 1);
});

test('a reply that finishes before submitRequest returns is not overwritten', async () => {
  const { hub, api, timers } = await setup();
  api.submitRequest = async (...args) => {
    api.calls.push(['submitRequest', ...args]);
    hub.event({ type: 'session.reply', origin: 'plugin:phone', phase: 'agent.final', sessionId: 's-claude', requestId: 'req-race0001', text: 'fast' });
    return { state: 'sent', message: '' };
  };
  hub.submit('s-claude', 'req-race0001', 'quick one');
  await timers.flush();
  assert.equal(hub.get('s-claude').request.state, 'done');
});

test('restart recovery follows CliDeck receipts for every receipt-backed state', async () => {
  const row = (id, state) => ({ id, sessionId: 's-claude', text: id, mode: 'receipt', state, message: '', at: 1, nextAt: 1 });
  const api = fakeApi();
  api.receipts = [
    { id: 'req-unc-done', state: 'complete', message: 'x' },
    { id: 'req-q-done', state: 'complete', message: '', answer: 'hi' },
    { id: 'req-q-work', state: 'working', message: '' },
    { id: 'req-q-pend', state: 'pending', message: '' },
  ];
  const { store } = tempStore({ requests: [row('req-unc-done', 'uncertain'), row('req-q-done', 'queued'), row('req-q-work', 'queued'), row('req-q-pend', 'queued'), row('req-q-none', 'queued')] });
  const hub = new Hub(api, { store, timers: manualTimers() });
  await hub.recoverRequests();
  const state = id => store.value.requests.find(value => value.id === id).state;
  assert.equal(state('req-unc-done'), 'done');
  assert.equal(state('req-q-done'), 'done');
  assert.equal(state('req-q-work'), 'working');
  assert.equal(state('req-q-pend'), 'queued');
  assert.equal(state('req-q-none'), 'queued');
});

test('if typing the answer fails, the prompt comes back', async () => {
  const { hub, api } = await setup();
  api.writeInput = async () => { throw Error('pty closed'); };
  hub.event(menu('s-claude'));
  const id = hub.get('s-claude').prompt.id;
  const result = await hub.choose('s-claude', id, '1');
  assert.equal(result.code, 'failed');
  assert.equal(hub.get('s-claude').prompt.id, id);
});

test('a status of working clears the answered-menu guard', async () => {
  const { hub } = await setup();
  hub.event(menu('s-claude'));
  await hub.choose('s-claude', hub.get('s-claude').prompt.id, '1');
  hub.event({ type: 'status', sessionId: 's-claude', state: 'working' });
  hub.event(menu('s-claude'));
  assert.ok(hub.get('s-claude').prompt, 'the same question asked again is a new prompt');
});

test('a retry of a pruned failed request reports the failure', async () => {
  const { hub, api, timers, store } = await setup();
  api.submitResults.push({ state: 'error', message: 'No saved conversation to resume.' });
  hub.submit('s-claude', 'req-fail0001', 'hello');
  await timers.flush();
  store.value.requests = [];
  const again = hub.submit('s-claude', 'req-fail0001', 'hello');
  assert.equal(again.state, 'failed');
  assert.match(again.message, /No saved conversation/);
});

test('recovery keeps receipt-backed states when the ledger cannot be read', async () => {
  const api = fakeApi({ api: { getRequests: async () => { throw Error('store broken'); } } });
  const { store } = tempStore({ requests: [{ id: 'req-unc00001', sessionId: 's-claude', text: 'x', mode: 'receipt', state: 'uncertain', message: 'm', at: 1, nextAt: 1 }] });
  const hub = new Hub(api, { store, timers: manualTimers() });
  await hub.recoverRequests();
  assert.equal(store.value.requests[0].state, 'uncertain');
});

test('recovery maps refused and unknown receipts safely and saves before releasing', async () => {
  const row = (id, state) => ({ id, sessionId: 's-claude', text: id, mode: 'receipt', state, message: '', at: 1, nextAt: 1 });
  const api = fakeApi();
  api.receipts = [{ id: 'req-refused1', state: 'complete', resultState: 'error', message: 'Could not resume.' }, { id: 'req-strange1', state: 'mystery', message: '' }];
  const { store } = tempStore({ requests: [row('req-refused1', 'queued'), row('req-strange1', 'queued')] });
  const order = [];
  const save = store.save.bind(store);
  store.save = () => { order.push('save'); save(); };
  api.releaseRequest = async id => { order.push(`release:${id}`); return true; };
  const hub = new Hub(api, { store, timers: manualTimers() });
  await hub.recoverRequests();
  const get = id => store.value.requests.find(value => value.id === id);
  assert.equal(get('req-refused1').state, 'failed');
  assert.equal(get('req-refused1').message, 'Could not resume.');
  assert.equal(get('req-strange1').state, 'uncertain');
  assert.ok(order.indexOf('save') < order.indexOf('release:req-refused1'));
});

const notice = id => `<task-notification>\n<task-id>${id}</task-id>\n<summary>Background command completed</summary>\n</task-notification>`;

test('hideNotices removes whole-line task notifications and keeps other text as it was', () => {
  assert.equal(hideNotices(notice('a')), '');
  assert.equal(hideNotices(`${notice('a')}\r\n${notice('b')}\r\n`), '');
  assert.equal(hideNotices(`please check X\n${notice('a')}`), 'please check X');
  assert.equal(hideNotices(`<task-notification>a</task-notification> check X\n<task-notification>b</task-notification>`),
    '<task-notification>a</task-notification> check X');
  assert.equal(hideNotices('what is a <task-notification> tag?  '), 'what is a <task-notification> tag?  ');
  assert.equal(hideNotices('  spaced prompt\n'), '  spaced prompt\n');
  assert.equal(hideNotices(`${notice('a')}\n    indented code\n`), '    indented code');
  assert.equal(hideNotices(`${notice('a')}\n   \n`), '');
});

test('chat history hides task notifications and keeps the visible turn count', async () => {
  const { hub, api } = await setup();
  api.turns['s-claude'] = [
    { role: 'user', text: 'run it' }, { role: 'agent', text: 'started' },
    { role: 'user', text: notice('a') }, { role: 'agent', text: 'it finished' },
    { role: 'user', text: `and now this\n${notice('b')}` },
  ];
  assert.deepEqual(await hub.getTurns('s-claude', 20), [
    { role: 'user', text: 'run it' }, { role: 'agent', text: 'started' }, { role: 'agent', text: 'it finished' },
    { role: 'user', text: 'and now this' },
  ]);
  api.turns['s-claude'].push({ role: 'agent', text: 'ok' }, { role: 'user', text: notice('c') });
  assert.deepEqual(await hub.getTurns('s-claude', 1), [{ role: 'agent', text: 'ok' }]);
});

test('history hides notifications CliDeck joined to typed text, and a cut-off notification at the start', async () => {
  const { hub, api } = await setup();
  api.turns['s-claude'] = [
    { role: 'user', text: `${notice('a').slice(25)}\nfirst question` }, { role: 'agent', text: 'one' },
    { role: 'user', text: `typed text\n${notice('b')}\n${notice('c')}` }, { role: 'agent', text: 'two' },
    { role: 'user', text: `${notice('d')}\nnext question` },
  ];
  assert.deepEqual(await hub.getTurns('s-claude', 20), [
    { role: 'user', text: 'first question' }, { role: 'agent', text: 'one' },
    { role: 'user', text: 'typed text' }, { role: 'agent', text: 'two' }, { role: 'user', text: 'next question' },
  ]);
  api.turns['s-claude'] = [{ role: 'user', text: notice('e').slice(30) }, { role: 'agent', text: 'three' }];
  assert.deepEqual(await hub.getTurns('s-claude', 20), [{ role: 'agent', text: 'three' }]);
});

test('task notification filtering applies only to Claude Code sessions', async () => {
  const { hub, api, changes } = await setup();
  api.turns['s-open'] = [{ role: 'user', text: notice('a') }];
  assert.deepEqual(await hub.getTurns('s-open', 5), [{ role: 'user', text: notice('a') }]);
  hub.event({ type: 'turn.user', sessionId: 's-open', text: notice('b'), at: 5 });
  assert.equal(changes.find(([kind]) => kind === 'turn')[1].text, notice('b'));
});

test('a live task notification is not shown as a user turn', async () => {
  const { hub, changes } = await setup();
  const before = changes.length;
  hub.event({ type: 'turn.user', sessionId: 's-claude', text: notice('a'), at: 5 });
  assert.equal(changes.length, before);
  assert.deepEqual(hub.get('s-claude').last, { role: 'agent', text: 'hello there' });
  hub.event({ type: 'turn.user', sessionId: 's-claude', text: `look\n${notice('b')}`, at: 6 });
  assert.deepEqual(changes.find(([kind]) => kind === 'turn')[1], { sessionId: 's-claude', role: 'user', text: 'look' });
});

test('the session list preview skips a trailing task notification', async () => {
  const { hub } = await setup({ api: { turns: { 's-claude': [{ role: 'agent', text: 'done it' }, { role: 'user', text: notice('a') }, { role: 'user', text: notice('b') }] } } });
  assert.deepEqual(hub.get('s-claude').last, { role: 'agent', text: 'done it' });
});

test('new sessions start in a CliDeck project, at desk size, with a clean name', async () => {
  const { hub, api } = await setup();
  const options = await hub.createOptions();
  assert.deepEqual(options.agents.map(row => row.id), ['claude-code', 'codex', 'opencode']);
  assert.deepEqual(options.projects, [{ id: 'p1', name: 'App' }]);

  const { id } = await hub.create({ provider: 'codex', projectId: 'p1', name: '  fix\u001b[2J  the\nbuild ' });
  const [, sent] = api.calls.find(([name]) => name === 'createSession');
  assert.deepEqual(sent, { provider: 'codex', projectId: 'p1', cwd: '/home/u/app', cols: 120, rows: 40, name: 'fix [2J the build' });
  assert.equal(hub.get(id).provider, 'codex');
});

test('a new session copies the size of the latest desk-sized session, never a phone-sized one', async () => {
  const { hub, api } = await setup({ api: { sessions: [
    { sessionId: 'wide', provider: 'claude-code', name: 'Wide', cwd: '/home/u/app', live: true, projectId: 'p1', cols: 150, rows: 45, lastAgentAt: 10 },
    { sessionId: 'narrow', provider: 'claude-code', name: 'Narrow', cwd: '/home/u/app', live: true, projectId: 'p1', cols: 28, rows: 60, lastAgentAt: 20 },
  ] } });
  await hub.create({ provider: 'claude-code', projectId: 'p1' });
  const [, sent] = api.calls.find(([name]) => name === 'createSession');
  assert.equal(sent.cols, 150); assert.equal(sent.rows, 45);
  // Unnamed sessions get an "Adjective Animal" name, as at the desk.
  assert.match(sent.name, /^[A-Z][a-z]+ [A-Z][a-z]+$/);
});

test('new sessions refuse unknown agents, unknown projects and long names, and explain a name clash', async () => {
  const { hub, api } = await setup();
  await assert.rejects(hub.create({ provider: 'shell', projectId: 'p1' }), /Choose an agent/);
  await assert.rejects(hub.create({ provider: 'codex', projectId: 'nope' }), /Choose a project/);
  // A folder sent by the phone is ignored: it always comes from the project.
  await hub.create({ provider: 'codex', projectId: 'p1', cwd: '/etc' });
  assert.equal(api.calls.find(([name]) => name === 'createSession')[1].cwd, '/home/u/app');
  await assert.rejects(hub.create({ provider: 'codex', projectId: 'p1', name: 'x'.repeat(81) }), /up to 80/);
  api.createResults.push(Error('Could not create the session.'));
  await assert.rejects(hub.create({ provider: 'codex', projectId: 'p1', name: 'Dup' }), /name "Dup" already used in App/);
});

test('a started session is reported even if the session list cannot be read afterwards', async () => {
  const { hub, api } = await setup();
  const getSessions = api.getSessions;
  api.createSession = async options => { api.calls.push(['createSession', options]); api.getSessions = async () => { throw Error('busy'); }; return { sessionId: 's-made' }; };
  assert.deepEqual(await hub.create({ provider: 'codex', projectId: 'p1' }), { id: 's-made' });
  api.getSessions = getSessions;
});

test('a session is not started if access changed meanwhile, and squashed or narrow sessions do not set the size', async () => {
  const { hub, api } = await setup({ api: { sessions: [
    { sessionId: 'flat', provider: 'claude-code', name: 'Flat', cwd: '/home/u/app', live: true, projectId: 'p1', cols: 200, rows: 3, lastAgentAt: 30 },
  ] } });
  await assert.rejects(hub.create({ provider: 'codex', projectId: 'p1' }, { allowed: () => false }), error => error.status === 401);
  assert.equal(api.calls.some(([name]) => name === 'createSession'), false);
  await hub.create({ provider: 'codex', projectId: 'p1' });
  const [, sent] = api.calls.find(([name]) => name === 'createSession');
  assert.equal(sent.cols, 120); assert.equal(sent.rows, 40);
});

test('the size is read fresh when a session starts', async () => {
  const { hub, api } = await setup({ api: { sessions: [
    { sessionId: 'desk', provider: 'claude-code', name: 'Desk', cwd: '/home/u/app', live: true, projectId: 'p1', cols: 150, rows: 45 },
  ] } });
  api.sessions[0].cols = 40;
  await hub.create({ provider: 'codex', projectId: 'p1' });
  assert.equal(api.calls.find(([name]) => name === 'createSession')[1].cols, 120);
});

test('numeric project IDs from CliDeck match the strings the phone sends back', async () => {
  const { hub, api } = await setup();
  api.projects = [{ id: 7, name: 'Seven', path: '/home/u/seven' }];
  const options = await hub.createOptions();
  assert.deepEqual(options.projects, [{ id: '7', name: 'Seven' }]);
  await hub.create({ provider: 'codex', projectId: '7' });
  const [, sent] = api.calls.find(([name]) => name === 'createSession');
  assert.equal(sent.projectId, 7); assert.equal(sent.cwd, '/home/u/seven');
});

test('if sizes cannot be read fresh, a new session gets the default desk size', async () => {
  const { hub, api } = await setup({ api: { sessions: [
    { sessionId: 'desk', provider: 'claude-code', name: 'Desk', cwd: '/home/u/app', live: true, projectId: 'p1', cols: 150, rows: 45 },
  ] } });
  const getSessions = api.getSessions;
  api.getSessions = async () => { throw Error('busy'); };
  await hub.create({ provider: 'codex', projectId: 'p1' });
  api.getSessions = getSessions;
  const [, sent] = api.calls.find(([name]) => name === 'createSession');
  assert.equal(sent.cols, 120); assert.equal(sent.rows, 40);
});

test('refreshes run one at a time, and one asked for during a refresh runs after it', async () => {
  const { hub, api } = await setup();
  let reads = 0, release;
  const getSessions = api.getSessions;
  api.getSessions = async () => { reads += 1; if (reads === 1) await new Promise(resolve => { release = resolve; }); return getSessions(); };
  const first = hub.sync();
  await new Promise(resolve => setImmediate(resolve));
  const second = hub.sync(), third = hub.sync();
  assert.equal(reads, 1);
  release();
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
  assert.equal(reads, 2);
});

test('an unnamed session gets a name no listed session uses, in one attempt', async () => {
  const { hub, api } = await setup();
  hub.random = () => 0; // would pick the first name, Blue Panda
  api.sessions.push({ sessionId: 's-blue', provider: 'codex', name: 'Blue Panda', cwd: '/home/u/app', live: true, projectId: 'p1' });
  await hub.create({ provider: 'codex', projectId: 'p1' });
  const sent = api.calls.filter(([name]) => name === 'createSession');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1].name, 'Blue Falcon');
});

test('a failed unnamed start shows CliDeck\'s message and is not retried', async () => {
  const { hub, api } = await setup();
  api.createResults.push(Error('Could not create the session.'));
  await assert.rejects(hub.create({ provider: 'codex', projectId: 'p1' }), /^Error: Could not create the session\.$/);
  assert.equal(api.calls.filter(([name]) => name === 'createSession').length, 1);
});

test('a status that arrives before a new session is listed is applied when it is', async () => {
  const { hub, api } = await setup();
  hub.event({ type: 'status', sessionId: 's-early', state: 'idle' });
  api.sessions.push({ sessionId: 's-early', provider: 'claude-code', name: 'Early', cwd: '/home/u/app', live: true, projectId: 'p1' });
  await hub.refresh();
  assert.equal(hub.get('s-early').status, 'idle');
});

test('status and menu events that arrive before a new session is listed are applied when it is', async () => {
  const { hub, api, attention } = await setup();
  hub.event({ type: 'status', sessionId: 's-late', state: 'idle' });
  hub.event(menu('s-late', 'Trust this folder?'));
  api.sessions.push({ sessionId: 's-late', provider: 'claude-code', name: 'Late', cwd: '/home/u/app', live: true, projectId: 'p1' });
  await hub.refresh();
  const row = hub.get('s-late');
  assert.equal(row.status, 'needs-you');
  assert.equal(row.prompt.context, 'Trust this folder?');
  assert.ok(attention.some(([kind, data]) => kind === 'prompt' && data.id === 's-late'));
  // Applied once only.
  await hub.refresh();
  assert.equal(hub.early.size, 0);
});

test('early events are kept for a bounded number of sessions', async () => {
  const { hub } = await setup();
  for (let index = 0; index < 60; index++) hub.event({ type: 'status', sessionId: `ghost-${index}`, state: 'working' });
  assert.equal(hub.early.size, 50);
  assert.equal(hub.early.has('ghost-0'), false);
});

test('two unnamed starts at the same time get different names', async () => {
  const { hub, api } = await setup();
  hub.random = () => 0;
  await Promise.all([hub.create({ provider: 'codex', projectId: 'p1' }), hub.create({ provider: 'codex', projectId: 'p1' })]);
  const names = api.calls.filter(([name]) => name === 'createSession').map(([, sent]) => sent.name);
  assert.equal(names.length, 2);
  assert.notEqual(names[0], names[1]);
  assert.equal(hub.reserved.size, 0);
});

const RULE = '─'.repeat(40);
const FIRST = 'hi';
const box = text => ['▐▛ Claude Code', RULE, `❯ ${text}`, RULE, '  ⏵⏵ auto mode on'];
const READY_SCREEN = box('Try "refactor <filepath>"');
const TRUST_SCREEN = ['Do you trust the files in this folder?', '', '❯ 1. Yes, I trust this folder', '  2. No, exit'];
// The screen as the plugin sees it: the input box shows whatever has been typed so far.
const typedScreen = api => () => {
  const typed = api.calls.filter(([name, , data]) => name === 'writeInput' && data !== '\r').map(([, , data]) => data).join('');
  return typed ? box(typed) : READY_SCREEN;
};
const writes = api => api.calls.filter(([name]) => name === 'writeInput').map(([, sessionId, data]) => [sessionId, data]);

test('the input box is ready when empty or showing a suggestion, not with typed text or a choice', () => {
  assert.equal(readyForInput(READY_SCREEN), true);
  assert.equal(readyForInput([RULE, '❯', RULE]), true);
  assert.equal(readyForInput(box('fix the login bug')), false);
  assert.equal(readyForInput(TRUST_SCREEN), false);
  assert.equal(readyForInput(['▐▛ Claude Code']), false);
  assert.equal(readyForInput(null), false);
});

test('a Claude Code session started from the phone gets its first prompt once the input box shows', async () => {
  const { hub, api, timers, attention } = await setup();
  let trust = true;
  const screen = typedScreen(api);
  hub.screenLines = () => trust ? TRUST_SCREEN : screen();
  const { id } = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  await timers.flush();
  assert.deepEqual(writes(api), []);
  trust = false;
  await timers.flush();
  assert.deepEqual(writes(api), [[id, FIRST], [id, '\r']]);
  // Its reply is shown but does not notify.
  hub.event({ type: 'agent.final', sessionId: id, text: 'Ready', at: 5 });
  assert.equal(attention.some(([kind]) => kind === 'reply'), false);
  hub.event({ type: 'agent.final', sessionId: id, text: 'Later reply', at: 6 });
  assert.equal(attention.filter(([kind]) => kind === 'reply').length, 1);
});

test('Enter is not pressed if the session changed after the first prompt was typed', async () => {
  const { hub, api, timers } = await setup();
  hub.screenLines = typedScreen(api);
  const write = api.writeInput;
  api.writeInput = async (sessionId, ...rest) => {
    const result = await write(sessionId, ...rest);
    hub.event({ type: 'status', sessionId, state: 'working' });
    return result;
  };
  const { id } = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  await timers.flush();
  assert.deepEqual(writes(api), [[id, FIRST]]);
});

test('Enter is not pressed if the box holds more than the first prompt', async () => {
  const { hub, api, timers } = await setup();
  const screen = typedScreen(api);
  hub.screenLines = () => { const lines = screen(); return api.calls.some(([name]) => name === 'writeInput') ? box(`${FIRST} and more`) : lines; };
  const { id } = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  await timers.flush();
  assert.deepEqual(writes(api), [[id, FIRST]]);
});

test('no first prompt for other agents, while an approval menu shows, for a ready session, or after the time limit', async () => {
  const { hub, api, timers, tick } = await setup();
  hub.screenLines = () => READY_SCREEN;
  await hub.create({ provider: 'codex', projectId: 'p1' });
  await timers.flush();
  assert.deepEqual(writes(api), []);

  hub.screenLines = () => null;
  const menuSession = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  hub.event(menu(menuSession.id));
  hub.screenLines = () => READY_SCREEN;
  await timers.flush();
  assert.deepEqual(writes(api), []);
  hub.event({ type: 'menu', sessionId: menuSession.id, choices: [] });

  hub.screenLines = () => null;
  const ready = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  hub.event({ type: 'status', sessionId: ready.id, state: 'idle' });
  hub.screenLines = () => READY_SCREEN;
  await timers.flush();
  assert.equal(writes(api).some(([sessionId]) => sessionId === ready.id), false);

  hub.screenLines = () => null;
  const late = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  tick(90 * 1000);
  hub.screenLines = () => READY_SCREEN;
  await timers.flush();
  assert.equal(writes(api).some(([sessionId]) => sessionId === late.id), false);
});

test('Enter waits for the typed first prompt to show on screen', async () => {
  const { hub, api, timers } = await setup();
  let echoes = 0;
  hub.screenLines = () => {
    const typed = api.calls.some(([name]) => name === 'writeInput');
    if (!typed) return READY_SCREEN;
    echoes += 1;
    return echoes < 3 ? box(FIRST.slice(0, 10)) : box(FIRST);
  };
  const { id } = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  await timers.flush();
  assert.deepEqual(writes(api), [[id, FIRST], [id, '\r']]);
});

test('an approval question or a session not listed yet delays the first prompt rather than cancelling it', async () => {
  const { hub, api, timers } = await setup();
  hub.screenLines = () => null;
  const { id } = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  hub.event(menu(id, 'Trust this folder?'));
  hub.screenLines = typedScreen(api);
  await timers.flush();
  assert.deepEqual(writes(api), []);
  hub.event({ type: 'menu', sessionId: id, choices: [] });
  await timers.flush();
  assert.deepEqual(writes(api), [[id, FIRST], [id, '\r']]);
});

test('a draft with more lines below the first prompt is not submitted', async () => {
  const { hub, api, timers } = await setup();
  hub.screenLines = () => api.calls.some(([name]) => name === 'writeInput')
    ? ['▐▛ Claude Code', RULE, `❯ ${FIRST}`, '  and delete the build folder', RULE] : READY_SCREEN;
  const { id } = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  await timers.flush();
  assert.deepEqual(writes(api), [[id, FIRST]]);
});

test('a later reply still notifies if the first prompt was replaced or Enter failed', async () => {
  const { hub, api, timers, attention } = await setup();
  hub.screenLines = typedScreen(api);
  const { id } = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  await timers.flush();
  hub.event({ type: 'turn.user', sessionId: id, text: 'something else', at: 5 });
  hub.event({ type: 'agent.final', sessionId: id, text: 'Done', at: 6 });
  assert.equal(attention.filter(([kind]) => kind === 'reply').length, 1);

  const write = api.writeInput;
  api.writeInput = async (sessionId, data) => { if (data === '\r') throw Error('gone'); return write(sessionId, data); };
  const second = await hub.create({ provider: 'claude-code', projectId: 'p1' });
  await timers.flush();
  await new Promise(resolve => setImmediate(resolve));
  hub.event({ type: 'agent.final', sessionId: second.id, text: 'Done', at: 7 });
  assert.equal(attention.filter(([kind]) => kind === 'reply').length, 2);
});

test('Esc: running sessions only, only the escape key, confirmation unless idle, desk approvals left alone', async () => {
  const { hub, api } = await setup();
  const pressed = () => api.calls.filter(([name]) => name === 'writeInput').map(([, id, data]) => [id, data]);
  // Status not known yet: asks first.
  assert.match((await hub.pressKey('s-claude', 'escape')).confirm, /Press Esc anyway/);
  assert.deepEqual(pressed(), []);
  assert.deepEqual(await hub.pressKey('s-claude', 'escape', { confirmed: true }), { ok: true });
  hub.event({ type: 'status', sessionId: 's-claude', state: 'idle' });
  assert.deepEqual(await hub.pressKey('s-claude', 'escape'), { ok: true });
  // While working it asks; a question the phone can answer needs no confirmation.
  hub.event({ type: 'status', sessionId: 's-claude', state: 'working' });
  assert.match((await hub.pressKey('s-claude', 'escape')).confirm, /Press Esc anyway/);
  hub.event(menu('s-claude'));
  assert.deepEqual(await hub.pressKey('s-claude', 'escape'), { ok: true });
  assert.deepEqual(pressed(), [['s-claude', '\x1b'], ['s-claude', '\x1b'], ['s-claude', '\x1b']]);
  // OpenCode approvals are for the desk unless the setting is on.
  hub.event(menu('s-open'));
  await assert.rejects(hub.pressKey('s-open', 'escape', { confirmed: true }), /at the desk/);
  await assert.rejects(hub.pressKey('s-dorm', 'escape', { confirmed: true }), /not running/);
  for (const key of ['enter', 'toString', ['escape'], undefined]) await assert.rejects(hub.pressKey('s-claude', key, { confirmed: true }), /not available/);
  assert.equal(pressed().length, 3);
});

test('closing a session needs its current name, closes it in CliDeck and drops it from the list', async () => {
  const { hub, api, changes } = await setup();
  await assert.rejects(hub.closeSession('s-claude', 'Someone else'), /changed/);
  await assert.rejects(hub.closeSession('s-claude'), /changed/);
  await assert.rejects(hub.closeSession('nope', 'Claude one'), /no longer exists/);
  assert.equal(api.calls.some(([name]) => name === 'closeSession'), false);
  assert.deepEqual(await hub.closeSession('s-claude', 'Claude one'), { ok: true });
  assert.deepEqual(api.calls.filter(([name]) => name === 'closeSession'), [['closeSession', 's-claude']]);
  assert.equal(hub.get('s-claude'), null);
  assert.ok(changes.some(([kind, data]) => kind === 'removed' && data.id === 's-claude'));
});

test('a close that CliDeck refuses is reported', async () => {
  const { hub, api } = await setup();
  api.closeSession = async () => false;
  await assert.rejects(hub.closeSession('s-claude', 'Claude one'), /did not close/);
});

test('a rename at the desk since the last refresh stops a close by the old name', async () => {
  const { hub, api } = await setup();
  api.sessions.find(row => row.sessionId === 's-claude').name = 'Renamed';
  await assert.rejects(hub.closeSession('s-claude', 'Claude one'), /changed/);
  assert.equal(api.calls.some(([name]) => name === 'closeSession'), false);
});
