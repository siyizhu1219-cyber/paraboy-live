// 零依赖 Node 版：静态页 + /api/stream 中转（花生壳内网穿透映射本机时用）
// 用法：node server.js   端口 process.env.PORT || 8787
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8787;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const QUALITY_ORDER = [
  ['ORIGIN', '原画'],
  ['FULL_HD1', '蓝光'],
  ['HD1', '超清'],
  ['SD1', '高清'],
  ['SD2', '高清'],
  ['LD', '标清'],
];

function decodePace(html) {
  let out = '';
  const re = /self\.__pace_f\.push\(\[\d+,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      out += JSON.parse(m[1]);
    } catch (e) {}
  }
  return out;
}

function extractRoom(text) {
  const marker = '"roomInfo":{"room":';
  let i = text.indexOf(marker);
  while (i >= 0) {
    const j = i + marker.length;
    if (text[j] === '{') {
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let k = j; k < text.length; k++) {
        const c = text[k];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
        } else if (c === '"') inStr = true;
        else if (c === '{') depth++;
        else if (c === '}') {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(text.slice(j, k + 1));
            } catch (e) {
              break;
            }
          }
        }
      }
    }
    i = text.indexOf(marker, i + 1);
  }
  return null;
}

const httpsify = (u) =>
  typeof u === 'string' ? u.replace(/^http:\/\//, 'https://') : u;

function parseRoom(room, webRid) {
  const live = room.status === 2;
  const hlsMap = (room.stream_url && room.stream_url.hls_pull_url_map) || {};
  const flvMap = (room.stream_url && room.stream_url.flv_pull_url) || {};
  const qualities = [];
  for (const [key, label] of QUALITY_ORDER) {
    if (hlsMap[key]) qualities.push({ key, label, hls: hlsMap[key].includes('thirdgame') ? `/api/hls?room=${encodeURIComponent(webRid)}&line=${qualities.length}` : httpsify(hlsMap[key]), raw: httpsify(hlsMap[key]), flv: flvMap[key] ? httpsify(flvMap[key]) : '' });
  }
  for (const key of Object.keys(hlsMap)) {
    if (!qualities.some((q) => q.key === key)) {
      qualities.push({ key, label: key, hls: hlsMap[key].includes('thirdgame') ? `/api/hls?room=${encodeURIComponent(webRid)}&line=${qualities.length}` : httpsify(hlsMap[key]), raw: httpsify(hlsMap[key]), flv: flvMap[key] ? httpsify(flvMap[key]) : '' });
    }
  }
  return {
    ok: true,
    room: webRid,
    live: live && qualities.length > 0,
    status: room.status,
    title: room.title || '',
    viewers: room.user_count_str || '',
    owner: (room.anchor && room.anchor.nickname) || (room.owner && room.owner.nickname) || '',
    avatar:
      ((room.anchor && room.anchor.avatar_thumb && room.anchor.avatar_thumb.url_list &&
        httpsify(room.anchor.avatar_thumb.url_list[0]).replace('/100x100/','/720x720/')) || ''),
    cover:
      (room.cover && room.cover.url_list && httpsify(room.cover.url_list[0])) || '',
    qualities,
    defaultQuality:
      (room.stream_url && room.stream_url.default_resolution) ||
      (qualities[0] && qualities[0].key) ||
      null,
  };
}

const FALLBACKS = (process.env.FALLBACKS || 'https://paraboy-api.onrender.com,https://paraboy-api2.onrender.com')
  .split(',').map((x) => x.trim()).filter(Boolean);
const cache = new Map(); // webRid -> {at, data}
async function fetchStreamCached(webRid) {
  const hit = cache.get(webRid);
  const ttl = 20000;
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  // 主站（新加坡）拿到的抖音拉流节点慢，优先借法兰克福出口解析
  if (false) {
    for (const base of FALLBACKS) {
      try {
        const r = await fetch(`${base}/api/stream?room=${webRid}&via=1`);
        const data = await r.json();
        if (data && data.ok) { cache.set(webRid, { at: Date.now(), data }); return data; }
      } catch (e2) {}
    }
  }
  try {
    const data = await fetchStream(webRid);
    cache.set(webRid, { at: Date.now(), data });
    return data;
  } catch (e) {
    // 本机 IP 被抖音限流时，借备用机房出口解析
    for (const base of FALLBACKS) {
      try {
        const r = await fetch(`${base}/api/stream?room=${webRid}&via=1`);
        const data = await r.json();
        if (data && data.ok) { cache.set(webRid, { at: Date.now(), data }); return data; }
      } catch (e2) {}
    }
    if (hit) return hit.data;
    throw e;
  }
}

const UAS = [UA,
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'];
async function fetchStream(webRid) {
  if (webRid.startsWith('huya:')) return fetchHuya(webRid.slice(5));
  let lastErr;
  for (const ua of UAS) {
    try { return await fetchStreamOnce(webRid, ua); }
    catch (e) { lastErr = e; }
  }
  throw lastErr;
}
let cookieCache = { at: 0, cookie: '' };
async function getCookie(ua) {
  if (cookieCache.cookie && Date.now() - cookieCache.at < 3600000) return cookieCache.cookie;
  try {
    const r = await fetch('https://www.douyin.com/', { headers: { 'User-Agent': ua }, redirect: 'manual' });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    const cookie = sc.map((c) => c.split(';')[0]).join('; ');
    if (cookie) cookieCache = { at: Date.now(), cookie };
    return cookie;
  } catch (e) { return ''; }
}
async function fetchStreamOnce(webRid, ua) {
  const cookie = await getCookie(ua);
  const resp = await fetch(`https://live.douyin.com/${webRid}`, {
    headers: {
      'User-Agent': ua,
      Referer: 'https://live.douyin.com/',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Upgrade-Insecure-Requests': '1',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    redirect: 'follow',
  });
  if (!resp.ok) throw new Error(`douyin http ${resp.status}`);
  const html = await resp.text();
  const decoded = decodePace(html);
  const room = extractRoom(decoded) || extractRoom(html.replace(/\\"/g, '"'));
  if (!room) throw new Error('room data not found');
  const data = parseRoom(room, webRid);
  const am = decoded.match(/"anchor":\{"id_str":"\d+","sec_uid":"[^"]+","nickname":"([^"]+)","avatar_thumb":\{"url_list":\["([^"]+)"/);
  if (am) {
    data.owner = am[1];
    data.avatar = httpsify(am[2]).replace('/100x100/', '/720x720/');
  }
  return data;
}

async function fetchHuya(roomId) {
  const resp = await fetch(`https://m.huya.com/${roomId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
    redirect: 'follow',
  });
  if (!resp.ok) throw new Error(`huya http ${resp.status}`);
  const html = await resp.text();
  const marker = 'window.HNF_GLOBAL_INIT = ';
  const i = html.indexOf(marker);
  if (i < 0) throw new Error('huya data not found');
  let depth = 0, inStr = false, esc = false, data = null;
  for (let k = i + marker.length; k < html.length; k++) {
    const c = html[k];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; }
    else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { data = JSON.parse(html.slice(i + marker.length, k + 1)); break; } }
  }
  if (!data) throw new Error('huya parse failed');
  const ri = data.roomInfo || {};
  const info = ri.tLiveInfo || {};
  const live = ri.eLiveStatus === 2 && !/重播/.test(info.sIntroduction || '');
  let hls = '';
  const qualities = [];
  const vs = info.tLiveStreamInfo && info.tLiveStreamInfo.vStreamInfo && info.tLiveStreamInfo.vStreamInfo.value;
  if (live && Array.isArray(vs)) {
    const order = { HS: 0, TX: 1, AL: 2 };
    vs.slice().sort((a, b) => (order[a.sCdnType] ?? 9) - (order[b.sCdnType] ?? 9)).forEach((v, idx) => {
      if (v.sHlsUrl && v.sStreamName && v.sCdnType !== 'AL') {
        qualities.push({ key: 'L' + idx, label: '线路' + (idx + 1),
          hls: `${httpsify(v.sHlsUrl)}/${v.sStreamName}.${v.sHlsUrlSuffix || 'm3u8'}?${v.sHlsAntiCode || ''}`, raw: `${httpsify(v.sHlsUrl)}/${v.sStreamName}.${v.sHlsUrlSuffix || 'm3u8'}?${v.sHlsAntiCode || ''}` });
      }
    });
  }
  const line = data.roomProfile && data.roomProfile.liveLineUrl;
  if (live && line && !qualities.length) {
    hls = Buffer.from(line, 'base64').toString('utf8');
    if (hls.startsWith('//')) hls = 'https:' + hls;
    qualities.push({ key: 'HD', label: '高清', hls });
  }
  hls = qualities.length ? qualities[0].hls : '';
  return {
    ok: true, room: 'huya:' + roomId, live: live && !!hls, status: live ? 2 : 4,
    title: info.sIntroduction || '', viewers: info.lUserCount ? String(info.lUserCount) : '',
    owner: info.sNick || '', avatar: info.sAvatar180 || '', cover: '',
    qualities,
    defaultQuality: qualities.length ? qualities[0].key : null,
  };
}
function sendJson(res, body, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') return sendJson(res, { ok: true });

  if (url.pathname === '/test') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.13/dist/hls.min.js"></script><video id=v muted autoplay playsinline controls style="width:100%"></video><pre id=log></pre><script>const log=m=>document.getElementById('log').textContent+=m+'\\n';fetch('/api/stream?room=616604666133').then(r=>r.json()).then(d=>{log('live '+d.live);const v=document.getElementById('v');if(window.Hls&&Hls.isSupported()){const h=new Hls();h.loadSource(d.qualities[0].hls);h.attachMedia(v);h.on(Hls.Events.MANIFEST_PARSED,()=>{log('manifest');v.play()});h.on(Hls.Events.ERROR,(e,data)=>log('err '+data.type+' '+data.details+' fatal='+data.fatal))}else{v.src=d.qualities[0].hls;v.play()}setInterval(()=>log('w='+v.videoWidth+' t='+v.currentTime.toFixed(1)+' ready='+v.readyState),5000)});</script>`);
  }
  if (url.pathname === '/api/stream') {
    const room = (url.searchParams.get('room') || '').trim();
    if (!/^[A-Za-z0-9_:]{3,40}$/.test(room)) {
      return sendJson(res, { ok: false, live: false, error: 'room 参数应为直播间数字 ID 或抖音号' }, 400);
    }
    try {
      if (url.searchParams.get('via')) {
        const data = await fetchStream(room);
        return sendJson(res, data);
      }
      return sendJson(res, await fetchStreamCached(room));
    } catch (e) {
      return sendJson(res, { ok: false, live: false, room, error: String((e && e.message) || e) }, 502);
    }
  }

  if (url.pathname === '/api/hls') {
    const room = (url.searchParams.get('room') || '').trim();
    const line = parseInt(url.searchParams.get('line') || '0', 10);
    try {
      const data = await fetchStreamCached(room);
      const q = (data.qualities || [])[line] || (data.qualities || [])[0];
      if (!q || !q.raw) return sendJson(res, { ok: false, error: 'no stream' }, 404);
      const r = await fetch(q.raw, { headers: { 'User-Agent': UA } });
      if (!r.ok) return sendJson(res, { ok: false, error: 'hls http ' + r.status }, 502);
      let text = await r.text();
      let base = new URL(q.raw);
      // 展平 master playlist：直接取 variant 分片列表，避免播放器嵌套解析失败
      if (text.includes('#EXT-X-STREAM-INF')) {
        const variant = text.split('\n').map(x => x.trim()).find(x => x && !x.startsWith('#'));
        if (variant) {
          const vurl = new URL(variant, base).href;
          const vr = await fetch(vurl, { headers: { 'User-Agent': UA } });
          if (vr.ok) { text = await vr.text(); base = new URL(vurl); }
        }
      }
      text = text.split('\n').map((ln) => {
        const t = ln.trim();
        if (!t) return ln;
        if (t.startsWith('#')) return ln.replace(/URI="([^"]+)"/, (m, u) => { const abs = new URL(u, base).href; return 'URI="' + (/\.m3u8/.test(abs) ? '/api/pl.m3u8?u=' : '/api/seg.ts?u=') + encodeURIComponent(abs) + '"'; });
        const seg = new URL(t, base).href;
        return (/\.m3u8/.test(seg) ? '/api/pl.m3u8?u=' : '/api/seg.ts?u=') + encodeURIComponent(seg);
      }).join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      return res.end(text);
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, 502);
    }
  }

  if (url.pathname === '/api/flv') {
    const room = (url.searchParams.get('room') || '').trim();
    const line = parseInt(url.searchParams.get('line') || '0', 10);
    try {
      const data = await fetchStreamCached(room);
      const q = (data.qualities || [])[line] || (data.qualities || [])[0];
      if (!q || !q.flv) return sendJson(res, { ok: false, error: 'no flv' }, 404);
      const r = await fetch(q.flv, { headers: { 'User-Agent': UA } });
      if (!r.ok) return sendJson(res, { ok: false, error: 'flv http ' + r.status }, 502);
      res.writeHead(200, { 'Content-Type': 'video/x-flv', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      const reader = r.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(Buffer.from(value)); }
      return res.end();
    } catch (e) { return sendJson(res, { ok: false, error: String((e && e.message) || e) }, 502); }
  }

  if (url.pathname === '/api/seg' || url.pathname === '/api/seg.ts' || url.pathname === '/api/pl.m3u8') {
    try {
      const u = new URL(url.searchParams.get('u') || ''); const url2 = u;
      if (!/(^|\.)(huya\.com|douyinliving\.com|douyincdn\.com|100ycdn\.com|livehwc4\.com)$/.test(u.hostname)) return sendJson(res, { ok: false, error: 'bad host' }, 400);
      const r = await fetch(u.href, { headers: { 'User-Agent': UA } });
      if (!r.ok) return sendJson(res, { ok: false, error: 'seg http ' + r.status }, 502);
      if (/\.m3u8/.test(u.pathname)) {
        let text = await r.text();
        text = text.split('\n').map((ln) => {
          const t = ln.trim();
          if (!t) return ln;
          if (t.startsWith('#')) return ln.replace(/URI="([^"]+)"/, (m, u) => { const abs = new URL(u, url2).href; return 'URI="' + (/\.m3u8/.test(abs) ? '/api/pl.m3u8?u=' : '/api/seg.ts?u=') + encodeURIComponent(abs) + '"'; });
          const abs = new URL(t, u).href;
          return (/\.m3u8/.test(abs) ? '/api/pl.m3u8?u=' : '/api/seg.ts?u=') + encodeURIComponent(abs);
        }).join('\n');
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        return res.end(text);
      }
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      return res.end();
    } catch (e) {
      return sendJson(res, { ok: false, error: String((e && e.message) || e) }, 502);
    }
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('index.html not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, () => {
  console.log(`和平精英直播间 domestic-live listening on http://0.0.0.0:${PORT}`);
});

// 晚间互 ping 防免费实例休眠冷启动（北京时间 19:00-01:00，每10分钟）
const PEERS = ['https://paraboy-live.onrender.com/', 'https://paraboy-api.onrender.com/'];
setInterval(() => {
  const h = (new Date().getUTCHours() + 8) % 24;
  if (h >= 19 || h < 1) PEERS.forEach((u) => fetch(u).catch(() => {}));
}, 10 * 60 * 1000);
