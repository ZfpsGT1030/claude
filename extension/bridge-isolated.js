// ISOLATED-world half of the Aero storage & fetch bridge. Owns chrome.storage.local, forwards cross-origin
// *.blooket.com requests to the MV3 service worker, and executes same-origin delegated fetches when requested
// by the background worker (so Next.js Server Action Origin checks succeed from any Blooket tab).
const TAG = 'aero-bridge-v1';
const BG_TAG = 'aero-bg-v1';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.__aero !== BG_TAG || msg.op !== 'sameOriginFetch') return false;
  (async () => {
    const method = String(msg.method || 'GET').toUpperCase();
    const headers = {};
    if (msg.headers && typeof msg.headers === 'object') {
      for (const [k, v] of Object.entries(msg.headers)) {
        if (/^(content-length|cookie|host|connection|origin|referer)$/i.test(k)) continue;
        if (Array.isArray(msg.formEntries) && /^content-type$/i.test(k)) continue;
        headers[k] = String(v);
      }
    }
    let body;
    if (Array.isArray(msg.formEntries)) {
      const fd = new FormData();
      for (const [k, v] of msg.formEntries) fd.append(String(k), String(v));
      body = fd;
    } else if (typeof msg.body === 'string') {
      body = msg.body;
    }
    const res = await fetch(String(msg.url), { method, headers, body, credentials: 'include' });
    const text = await res.text().catch(() => '');
    const resHeaders = {};
    for (const h of ['x-action-redirect', 'location', 'content-type']) {
      const val = res.headers.get(h);
      if (val !== null) resHeaders[h] = val;
    }
    sendResponse({ ok: true, value: { ok: res.ok, status: res.status, url: res.url, headers: resHeaders, text } });
  })().catch(e => {
    sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
  });
  return true;
});

window.addEventListener('message', async event => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.__aero !== TAG || data.kind !== 'req') return;
  let ok = false, value = null, error = null;
  try {
    if (data.op === 'get') { const got = await chrome.storage.local.get(data.key); value = got[data.key] ?? null; ok = true; }
    else if (data.op === 'set') { await chrome.storage.local.set({[data.key]: data.value}); value = true; ok = true; }
    else if (data.op === 'remove') { await chrome.storage.local.remove(data.key); value = true; ok = true; }
    else if (data.op === 'openTab') {
      const res = await chrome.runtime.sendMessage({ __aero: BG_TAG, op: 'openTab', url: data.key, active: !!(data.value && data.value.active) });
      if (res && res.ok) { ok = true; value = res.value || true; }
      else { ok = false; error = (res && res.error) || 'openTab failed'; }
    }
    else if (data.op === 'fetch') {
      const opts = data.value && typeof data.value === 'object' ? data.value : {};
      const res = await chrome.runtime.sendMessage({
        __aero: BG_TAG, op: 'fetch', url: data.key,
        method: opts.method || 'GET', headers: opts.headers || {},
        body: opts.body, formEntries: opts.formEntries
      });
      if (res && res.ok) { ok = true; value = res.value; }
      else { ok = false; error = (res && res.error) || 'background fetch failed'; }
    }
  } catch (e) { ok = false; error = e && e.message ? e.message : String(e); }
  window.postMessage({__aero: TAG, kind: 'res', id: data.id, ok, value, error}, '*');
});
window.postMessage({__aero: TAG, kind: 'ready'}, '*');
