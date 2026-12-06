// MV3 service worker for Aero Blooket.
// Proxies *.blooket.com HTTP requests across subdomains. For play.blooket.com POSTs (Next.js Server Actions,
// which verify Origin === play.blooket.com), delegates the same-origin fetch to a single shared play.blooket.com
// content script (reusing an existing tab or ref-counting one quiet inactive tab across parallel joins).
const BG_TAG = 'aero-bg-v1';
const BLOOKET_URL_RE = /^https:\/\/([a-z0-9-]+\.)?blooket\.com(\/|$)/i;
const PLAY_ORIGIN = 'https://play.blooket.com';

let sharedPlayTab = null; // { tabId, created }
let sharedPlayInit = null;
let activePlayOps = 0;
let closePlayTimer = null;

const bgSleep = ms => new Promise(r => setTimeout(r, ms));

async function acquirePlayTab() {
  if (closePlayTimer) { clearTimeout(closePlayTimer); closePlayTimer = null; }
  if (sharedPlayTab) {
    try {
      const existing = await chrome.tabs.get(sharedPlayTab.tabId);
      if (existing && existing.id && String(existing.url || '').startsWith(PLAY_ORIGIN + '/')) {
        activePlayOps++;
        return sharedPlayTab;
      }
    } catch {}
    sharedPlayTab = null;
  }
  if (!sharedPlayInit) {
    sharedPlayInit = (async () => {
      const tabs = await chrome.tabs.query({ url: PLAY_ORIGIN + '/*' });
      const existing = tabs.find(t => t.id && t.status === 'complete' && !String(t.url || '').includes('/host'));
      if (existing) return { tabId: existing.id, created: false };
      const created = await chrome.tabs.create({ url: PLAY_ORIGIN + '/play', active: false });
      await new Promise(resolve => {
        const done = () => { chrome.tabs.onUpdated.removeListener(onUpd); resolve(); };
        const timer = setTimeout(done, 12000);
        const onUpd = (id, info) => { if (id === created.id && info.status === 'complete') { clearTimeout(timer); done(); } };
        chrome.tabs.onUpdated.addListener(onUpd);
      });
      await bgSleep(250);
      return { tabId: created.id, created: true };
    })().finally(() => { sharedPlayInit = null; });
  }
  const slot = await sharedPlayInit;
  sharedPlayTab = slot;
  activePlayOps++;
  return slot;
}

function releasePlayTab(slot) {
  activePlayOps = Math.max(0, activePlayOps - 1);
  if (activePlayOps === 0 && slot && slot.created) {
    if (closePlayTimer) clearTimeout(closePlayTimer);
    closePlayTimer = setTimeout(async () => {
      closePlayTimer = null;
      if (activePlayOps > 0) return;
      const id = slot.tabId;
      if (sharedPlayTab && sharedPlayTab.tabId === id) sharedPlayTab = null;
      try { await chrome.tabs.remove(id); } catch {}
    }, 1500);
  }
}

async function sendToPlayTabWithRetry(tabId, payload) {
  let lastErr = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      return await chrome.tabs.sendMessage(tabId, payload);
    } catch (e) {
      lastErr = e;
      if (/receiving end does not exist|message port closed/i.test(String(e?.message || ''))) {
        await bgSleep(180);
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error('Could not reach play.blooket.com bridge.');
}

async function runFetchInBg(msg) {
  const url = String(msg.url || '');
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
  const res = await fetch(url, { method, headers, body, credentials: 'include' });
  const text = await res.text().catch(() => '');
  const resHeaders = {};
  for (const h of ['x-action-redirect', 'location', 'content-type']) {
    const val = res.headers.get(h);
    if (val !== null) resHeaders[h] = val;
  }
  return { ok: res.ok, status: res.status, url: res.url, headers: resHeaders, text };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.__aero !== BG_TAG) return false;
  if (msg.op === 'openTab') {
    (async () => {
      const url = String(msg.url || '');
      if (!BLOOKET_URL_RE.test(url)) { sendResponse({ ok: false, error: 'Blocked non-Blooket URL.' }); return; }
      const tab = await chrome.tabs.create({ url, active: !!msg.active });
      sendResponse({ ok: true, value: { tabId: tab?.id || null } });
    })().catch(error => sendResponse({ ok: false, error: error && error.message ? error.message : String(error) }));
    return true;
  }
  if (msg.op !== 'fetch') return false;
  (async () => {
    const url = String(msg.url || '');
    if (!BLOOKET_URL_RE.test(url)) {
      sendResponse({ ok: false, error: 'Blocked non-Blooket URL.' });
      return;
    }
    const method = String(msg.method || 'GET').toUpperCase();
    // Next.js Server Action POSTs on play.blooket.com check Origin === https://play.blooket.com.
    if (method === 'POST' && url.startsWith(PLAY_ORIGIN + '/')) {
      const slot = await acquirePlayTab();
      try {
        const delegated = await sendToPlayTabWithRetry(slot.tabId, {
          __aero: BG_TAG, op: 'sameOriginFetch', url, method,
          headers: msg.headers || {}, body: msg.body, formEntries: msg.formEntries
        });
        if (delegated && delegated.ok) sendResponse({ ok: true, value: delegated.value });
        else sendResponse({ ok: false, error: (delegated && delegated.error) || 'delegated fetch failed' });
      } finally {
        releasePlayTab(slot);
      }
      return;
    }
    const value = await runFetchInBg(msg);
    sendResponse({ ok: true, value });
  })().catch(error => {
    sendResponse({ ok: false, error: error && error.message ? error.message : String(error) });
  });
  return true;
});
