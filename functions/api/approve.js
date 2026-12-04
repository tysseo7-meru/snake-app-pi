// Snake Park payment approval: called by the app when Pi asks for server approval.
// The API key lives only in the Pages secret PI_NETWORK_API_KEY (set by the owner).
export async function onRequestPost({ request, env }) {
  try {
    if (!env.PI_NETWORK_API_KEY) return json({ error: 'server key not configured' }, 500);
    const { paymentId } = await request.json();
    if (!paymentId) return json({ error: 'paymentId required' }, 400);
    const url = 'https://api.minepi.com/v2/payments/' + encodeURIComponent(paymentId) + '/approve';
    const headers = { 'Authorization': 'Key ' + env.PI_NETWORK_API_KEY };
    const attempt = async () => {
      const res = await fetch(url, { method: 'POST', headers });
      if (res.ok) return { ok: true };
      const body = (await res.text().catch(() => '')).slice(0, 300);
      // The Pi SDK can fire the approval callback twice for one payment; the
      // second call gets "already_approved", which is success, not an error.
      if (body.includes('already_approved')) return { ok: true, note: 'already_approved' };
      return { ok: false, status: res.status, body };
    };
    let r = await attempt();
    if (!r.ok) { // one retry: a transient Pi-side failure should not kill the payment
      const first = r;
      await new Promise(x => setTimeout(x, 800));
      r = await attempt();
      if (!r.ok) return json({ error: 'pi approve failed', status: r.status, detail: r.body || first.body, firstStatus: first.status }, 502);
    }
    return json({ ok: true });
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
}
