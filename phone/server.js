const { execFile } = require('node:child_process');
const { JsonStore } = require('./lib/store');
const { Auth } = require('./lib/auth');
const { Push } = require('./lib/push');
const { Hub, snippet } = require('./lib/hub');
const { PhoneServer } = require('./lib/http');
const { Screens } = require('./lib/screens');

const REQUIRED = ['getSessions', 'getProjects', 'getTurns', 'submitRequest', 'getRequests', 'releaseRequest', 'sendPrompt', 'writeInput'];

// Best effort: this machine's tailnet name, so status can show the phone's address.
function tailnetName() {
  return new Promise(resolve => {
    execFile('tailscale', ['status', '--json'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve(''); return; }
      try { resolve(String(JSON.parse(stdout)?.Self?.DNSName || '').replace(/\.$/, '')); } catch { resolve(''); }
    });
  });
}

async function activate(api) {
  const missing = REQUIRED.filter(name => typeof api[name] !== 'function');
  if (missing.length) throw Error(`Phone needs a newer CliDeck plugin API (missing ${missing.join(', ')}). Update CliDeck and restart it.`);

  const store = new JsonStore(api.dataDir, 'phone.json', () => ({ version: 1, devices: [], subscriptions: [], requests: [] }));
  if (store.error) throw Error(store.error);
  const auth = new Auth(store);
  const push = new Push(store, { log: message => api.log(message) });
  let server = null;
  let port = 0;
  let listenError = '';

  const notifyPhones = (title, body, sessionId) => {
    if (!push.subscriptions.length) return;
    // An open, visible phone page already shows the change.
    if (server && server.viewers > 0) return;
    push.notify({ title, body, url: sessionId ? `/#/s/${sessionId}` : '/', tag: sessionId || 'clideck' }).catch(() => {});
  };

  const hub = new Hub(api, {
    store,
    onChange: (kind, data) => server?.broadcast(kind, data),
    onAttention: (kind, session) => {
      if (kind === 'prompt' && api.getSetting('push-approvals') !== false) {
        notifyPhones(`${session.name} needs you`, snippet(session.prompt?.context || 'An approval prompt is waiting.', 200), session.id);
      } else if (kind === 'reply' && api.getSetting('push-replies') === true) {
        notifyPhones(`${session.name} replied`, session.last?.text || '', session.id);
      }
    },
  });

  api.onEvent(['status', 'menu', 'turn.user', 'agent.final', 'session.reply'], event => hub.event(event));

  // Live terminal: the plugin keeps its own copy of each session's screen from
  // the raw output. A CliDeck without the output event leaves the view off.
  // Output for a session the hub has not listed yet is kept; the next refresh
  // drops screens of sessions that are not live.
  let screens = new Screens({
    sizeOf: id => hub.sizeOf(id),
    checkSize: async id => {
      if (typeof api.getSession !== 'function') return null;
      const snap = await api.getSession(id);
      return snap ? { cols: snap.cols, rows: snap.rows, pid: snap.pid } : null;
    },
    log: message => api.log(message),
  });
  try {
    api.onEvent('output', event => screens.output(event?.sessionId, event?.data));
    api.onEvent('session.created', event => screens.started(event?.sessionId, event || {}));
  } catch (error) {
    api.log(`phone: live terminal is off: ${error.message}`);
    screens = null;
  }
  const syncScreens = () => {
    if (!screens) return;
    screens.retain(id => hub.isLive(id));
    for (const id of screens.entries.keys()) { const size = hub.sizeOf(id); if (size) screens.resize(id, size.cols, size.rows); }
  };
  // Several lifecycle events can arrive together; one refresh covers them. An
  // event during a refresh queues one more, so a session created after the
  // snapshot was taken is never missed.
  let refreshing = false, again = false;
  const refresh = async () => {
    if (refreshing) { again = true; return; }
    refreshing = true;
    try {
      do { again = false; await hub.refresh().catch(error => api.log(`phone refresh: ${error.message}`)); } while (again);
      // Only after the last pass: an earlier pass may predate a session that just started.
      syncScreens();
    } finally { refreshing = false; }
  };
  api.onEvent(['session.created', 'session.closed', 'config'], () => { refresh(); });
  api.onEvent('user.notice', notice => {
    if (notice.origin === `plugin:${api.id}` || api.getSetting('push-notices') === false) return;
    const session = hub.get(notice.sessionId);
    notifyPhones(session ? session.name : 'CliDeck', String(notice.text || ''), session?.id);
  });

  const requirePairing = () => api.getSetting('access') !== 'open';
  const allowedHosts = () => String(api.getSetting('allowed-hosts') || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  let pairingWas = requirePairing();
  let hostsWere = allowedHosts().join(' ');
  // Open-mode subscriptions left from before a restart into paired mode.
  if (pairingWas && push.subscriptions.some(row => row.deviceId === 'open')) push.forgetDevice('open');
  const restartServer = async () => {
    const wanted = Number(api.getSetting('port')) || 7843;
    if (server && port === wanted) return;
    if (server) { await server.close(); server = null; }
    const next = new PhoneServer({ dir: api.dir, hub, auth, push, screens, log: message => api.log(message), requirePairing, allowedHosts });
    try {
      port = await next.listen(wanted);
      server = next; listenError = '';
      api.log(`phone page listening on http://127.0.0.1:${port}`);
    } catch (error) {
      await next.close().catch(() => {});
      port = 0;
      listenError = `Cannot listen on 127.0.0.1:${wanted}: ${error.message}. Choose another port in the Phone settings.`;
      api.log(listenError);
    }
  };

  // Settings changes can arrive back to back; restarts run one at a time.
  let serverJob = Promise.resolve();
  const startServer = () => (serverJob = serverJob.then(restartServer).catch(error => api.log(`phone: ${error.message}`)));
  api.onSettingsChange(() => {
    // Turning pairing back on drops every browser that came in without it.
    const pairing = requirePairing();
    if (pairing && !pairingWas) { server?.pairingTurnedOn(); push.forgetDevice('open'); }
    // Streams opened under a host name that may no longer be allowed reconnect and are checked again.
    const hosts = allowedHosts().join(' ');
    if (!pairing && hosts !== hostsWere) server?.disconnectDevice('open');
    pairingWas = pairing; hostsWere = hosts;
    startServer();
  });
  api.onShutdown(async () => {
    hub.close();
    await serverJob;
    if (server) await server.close();
  });

  const status = async () => {
    const host = await tailnetName();
    const ready = Boolean(server);
    const next = !ready ? listenError || 'The phone page is not running.'
      : !requirePairing() ? (push.subscriptions.some(row => row.deviceId === 'open') ? 'Ready. Pairing is off: any browser that can reach the page can use it.'
        : `Pairing is off. Open the address your reverse proxy serves for 127.0.0.1:${port} on the phone, and add its host name to Allowed host names. Notifications need HTTPS.`)
      : !auth.devices.length ? `Run tailscale serve --bg ${port} on this computer, open ${host ? `https://${host}` : 'this computer\'s tailnet address'} on the phone, then create a code with clideck phone/pair.`
      : !push.subscriptions.length ? 'Paired. Turn on notifications from the phone page\'s menu to get push alerts.'
      : 'Ready.';
    return {
      ok: ready, port: ready ? port : null, local: ready ? `http://127.0.0.1:${port}` : null,
      tailnet: host ? `https://${host}` : null,
      pairing: requirePairing(), devices: auth.list().length, pushSubscriptions: push.subscriptions.length, viewers: server?.viewers || 0, next,
    };
  };
  const json = value => ({ stdout: `${JSON.stringify(value, null, 2)}\n` });
  const fail = error => ({ stderr: `Phone: ${error.message}\n`, exitCode: 1 });

  api.registerCommand('status', async ({ args }) => {
    if (args.length) return fail(Error('Use phone/status.'));
    const value = await status();
    return { ...json(value), exitCode: value.ok ? 0 : 1 };
  });
  api.registerCommand('pair', async ({ args }) => {
    if (args.length) return fail(Error('Use phone/pair.'));
    if (!server) return fail(Error(listenError || 'The phone page is not running.'));
    if (!requirePairing()) return fail(Error('Pairing is off: Access is set to Trusted network in the Phone settings.'));
    const { code, expiresAt } = auth.createCode();
    return json({ ok: true, code, expiresAt: new Date(expiresAt).toISOString(),
      next: 'Open the phone page and enter this code. It works once and expires in 10 minutes.' });
  });
  api.registerCommand('devices', async ({ args }) => {
    try {
      if (args.length === 0) return json({ ok: true, devices: auth.list() });
      if (args.length !== 2 || args[0] !== 'revoke') throw Error('Use phone/devices [revoke <device-id>].');
      if (!auth.revoke(args[1])) throw Error('No paired phone has that ID.');
      push.forgetDevice(args[1]);
      server?.disconnectDevice(args[1]);
      return json({ ok: true, devices: auth.list() });
    } catch (error) { return fail(error); }
  });

  // Desktop Settings card: a Pair button shows the code in a toast.
  api.onClientMessage('pair', async (data, context) => {
    if (!server) { context.reply('paired', { ok: false, message: listenError || 'The phone page is not running.' }); return; }
    if (!requirePairing()) { context.reply('paired', { ok: false, message: 'Pairing is off: Access is set to Trusted network in the Phone settings.' }); return; }
    const { code, expiresAt } = auth.createCode();
    context.reply('paired', { ok: true, code, expiresAt, ...(await status()) });
  });

  await hub.start();
  await startServer();
}

module.exports = { activate };
