// stun-jump: Lucky STUN webhook -> KV (+ DNS A record); traffic always goes DIRECT to home.
// Bindings: KV STUN; secrets UPDATE_TOKEN, CF_DNS_TOKEN; var ZONE_ID.
// Update: POST /_update  Authorization: Bearer <UPDATE_TOKEN>  body {"name":"immich","addr":"#{ipAddr}"} -> "success"
// Native host (e.g. photos.example.com): page = full-screen iframe of https://<direct>:<port>/ (same-site, cookies work),
//   /.well-known/immich -> {"api":{"endpoint":"https://<direct>:<port>/api"}} so the app connects directly.
// Path mode: https://go.<zone>/<name>/...  (302 to direct origin; well-known also served)
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
const ADDR_RE = /^(\d{1,3}\.){3}\d{1,3}:\d{1,5}$/;
const NAME_RE = /^[a-z0-9-]{1,40}$/;

// ===== 按自己的情况改这里 =====
// name -> 直连主机名（这个 A 记录由 Worker 自动改成 STUN 公网 IP；Lucky 用真证书终结 TLS）
// dnsRecord = Cloudflare 里该 A 记录的 record id（不想自动改 DNS 就删掉这一项，改用 IP 直连）
const SITES = {
  immich: { direct: 'im.example.com', dnsRecord: 'YOUR_DNS_RECORD_ID', title: 'Immich' },
};
// 固定域名 -> name：打开 photos.example.com 就是全屏 immich，App 里也填这个
const HOSTS = { 'photos.example.com': 'immich' };

function authed(req, env) {
  const h = req.headers.get('authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!env.UPDATE_TOKEN || t.length !== env.UPDATE_TOKEN.length) return false;
  let d = 0; for (let i = 0; i < t.length; i++) d |= t.charCodeAt(i) ^ env.UPDATE_TOKEN.charCodeAt(i);
  return d === 0;
}
function origin(name, rec) {
  const s = SITES[name];
  const [ip, port] = rec.addr.split(':');
  return s ? `https://${s.direct}:${port}` : `${rec.scheme}://${ip}:${port}`;
}
async function getRec(env, name) {
  return NAME_RE.test(name) ? env.STUN.get('addr:' + name, { type: 'json', cacheTtl: 30 }) : null;
}
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function shell(name, o, path) {
  const title = (SITES[name] && SITES[name].title) || name;
  const src = esc(o + path);
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><link rel="icon" href="${esc(o)}/favicon.ico"><meta name="theme-color" content="#000">
<style>html,body{margin:0;height:100%;background:#000}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style></head>
<body><iframe src="${src}" allow="fullscreen; clipboard-read; clipboard-write; autoplay; geolocation" allowfullscreen></iframe></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
async function syncDns(env, name, ip) {
  const s = SITES[name];
  if (!s || !s.dnsRecord || !env.CF_DNS_TOKEN || !env.ZONE_ID) return 'skip';
  const u = `https://api.cloudflare.com/client/v4/zones/${env.ZONE_ID}/dns_records/${s.dnsRecord}`;
  const H = { authorization: 'Bearer ' + env.CF_DNS_TOKEN, 'content-type': 'application/json' };
  const cur = await (await fetch(u, { headers: H })).json();
  if (cur.success && cur.result.content === ip) return 'same';
  const r = await (await fetch(u, { method: 'PATCH', headers: H, body: JSON.stringify({ content: ip }) })).json();
  return r.success ? 'updated' : 'dns-error';
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === '/_update') {
      if (req.method !== 'POST') return json({ ok: false, err: 'method' }, 405);
      if (!authed(req, env)) return json({ ok: false, err: 'unauthorized' }, 401);
      let b; try { b = await req.json(); } catch { return json({ ok: false, err: 'bad json' }, 400); }
      const name = String(b.name || '').toLowerCase(), addr = String(b.addr || '').trim();
      if (!NAME_RE.test(name) || !ADDR_RE.test(addr)) return json({ ok: false, err: 'bad name/addr' }, 400);
      const rec = { addr, scheme: b.scheme === 'https' ? 'https' : 'http', ts: new Date().toISOString() };
      await env.STUN.put('addr:' + name, JSON.stringify(rec));
      let dns; try { dns = await syncDns(env, name, addr.split(':')[0]); } catch (e) { dns = 'dns-exception'; }
      return json({ ok: true, name, ...rec, dns, result: 'success' });
    }
    if (p.startsWith('/_addr/')) {
      if (!authed(req, env)) return json({ ok: false, err: 'unauthorized' }, 401);
      const rec = await env.STUN.get('addr:' + p.slice(7).toLowerCase(), 'json');
      return rec ? json(rec) : json({ ok: false, err: 'not found' }, 404);
    }

    // native-looking host: page shell + discovery, all traffic direct
    const hname = HOSTS[url.hostname];
    if (hname) {
      const rec = await getRec(env, hname);
      if (!rec) return new Response('origin unknown', { status: 503 });
      const o = origin(hname, rec);
      if (hname === 'immich' && p === '/.well-known/immich') return json({ api: { endpoint: o + '/api' } });
      if (hname === 'immich' && (p.startsWith('/api/') || p === '/api')) // non-browser clients that skip discovery: send them direct (keeps method)
        return new Response(null, { status: 307, headers: { location: o + p + url.search, 'cache-control': 'no-store' } });
      return shell(hname, o, p + url.search);
    }

    // path mode: https://go.<zone>/<name>/<path>
    const m = p.match(/^\/([a-z0-9-]+)(\/.*)?$/i);
    if (!m) return new Response('usage: /<name>/', { status: 404 });
    const name = m[1].toLowerCase(), rest = m[2] || '/';
    const rec = await getRec(env, name);
    if (!rec) return new Response('no address for ' + name, { status: 404, headers: { 'cache-control': 'no-store' } });
    const o = origin(name, rec);
    if (rest === '/.well-known/immich') return json({ api: { endpoint: o + '/api' } });
    return new Response(null, { status: 302, headers: { location: o + rest + url.search, 'cache-control': 'no-store' } });
  }
};
