// ADMS push panel: shows the connection to the attendance server and simulates
// an enrolment-station capture (random template bytes, not biometric data).
(function () {
  const $ = (id) => document.getElementById(id);
  const LABELS = {
    disabled: 'Off (set ZK_ADMS_URL)',
    connecting: 'Connecting…',
    pending: 'Waiting for approval on the server',
    approved: 'Connected and approved',
    blocked: 'Blocked by the server',
    offline: 'Server unreachable (punches are kept)',
  };

  async function refresh() {
    try {
      const res = await fetch('/api/adms/status');
      if (!res.ok) return;
      const s = await res.json();
      $('adms-serial').textContent = s.serial;
      const state = $('adms-state');
      state.textContent = LABELS[s.state] || s.state;
      state.className = 'adms-state-' + s.state;
      $('adms-server').textContent = s.server || '—';
      $('adms-contact').textContent = s.lastContact ? new Date(s.lastContact).toLocaleTimeString() : '—';
      $('adms-queued').textContent = String(s.queuedPunches);
      $('adms-dot').style.background = s.state === 'approved' ? '#4ade80' : s.state === 'pending' ? '#facc15' : '#f87171';
    } catch (_) {}
  }

  $('adms-capture')?.addEventListener('click', async () => {
    const pin = ($('adms-pin').value || '').trim();
    const note = $('adms-note');
    note.textContent = 'Capturing…';
    try {
      const res = await fetch('/api/adms/capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: pin }),
      });
      const body = await res.json().catch(() => ({}));
      note.textContent = body.ok ? `Face and fingerprint captured for PIN ${pin} and sent to the server.` : `Not captured: ${body.reason || res.status}`;
    } catch (err) {
      note.textContent = 'Not captured: ' + err.message;
    }
  });

  refresh();
  setInterval(refresh, 2000);
})();
