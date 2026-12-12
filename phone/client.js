// Phone — desktop half. Adds a "Pair a phone" button to the plugin's Settings card
// and to the app menu. The code is shown in a toast; it works once for 10 minutes.
export function activate(api) {
  const pair = () => api.send('pair', {});
  const cleanups = [
    api.onMessage('paired', (data) => {
      if (!data?.ok) {
        api.toast('error', { title: 'Phone', body: data?.message || 'Could not create a pairing code.' });
        return;
      }
      const where = data.tailnet ? `Open ${data.tailnet} on your phone` : `Run tailscale serve --bg ${data.port}, open this computer's tailnet address on your phone`;
      api.toast('info', { id: 'phone-pair', title: `Pairing code: ${data.code}`,
        body: `${where} and enter the code. It works once and expires in 10 minutes.`, duration: 600_000 });
    }),
    api.registerAction({ id: 'pair', label: 'Pair a phone', icon: 'phone', placements: ['plugin.settings', 'toolbar'], run: pair }),
  ];
  return () => cleanups.forEach((cleanup) => cleanup());
}
