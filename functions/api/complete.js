// Snake Park payment completion: called by the app after the blockchain
// transaction exists, and also to finish a payment interrupted earlier.
// The API key lives only in the Pages secret PI_NETWORK_API_KEY (set by the owner).
export async function onRequestPost({ request, env }) {
  try {
    if (!env.PI_NETWORK_API_KEY) return json({ error: 'server key not configured' }, 500);
    const { paymentId, txid } = await request.json();
    if (!paymentId || !txid) return json({ error: 'paymentId and txid required' }, 400);
    const url = 'https://api.minepi.com/v2/payments/' + encodeURIComponent(paymentId) + '/complete';
    const headers = { 'Authorization': 'Key ' + env.PI_NETWORK_API_KEY, 'Content-Type': 'application/json' };
    const body = JSON.stringify({ txid });
    const attempt = async () => {
      const res = await fetch(url, { method: 'POST', headers, body });
      if (res.ok) return { ok: true };
      const text = (await res.text().catch(() => '')).slice(0, 300);
      // Same duplicate-callback situation as approve: already completed is success.
      if (text.includes('already_completed')) return { ok: true, note: 'already_completed' };
      return { ok: false, status: res.status, body: text };
    };
    let r = await attempt();
    if (!r.ok) { // one retry, same reason as approve
      const first = r;
      await new Promise(x => setTimeout(x, 800));
      r = await attempt();
      if (!r.ok) return json({ error: 'pi complete failed', status: r.status, detail: r.body || first.body, firstStatus: first.status }, 502);
    }
    return json({ ok: true });
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
}
