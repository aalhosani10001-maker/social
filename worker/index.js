// Rased (راصد) — Cloudflare Worker: password lock, Meta (Instagram + Facebook Page) linking,
// archive import in small batches, hourly snapshots of new posts, JSON API for web/.
// Secrets (never in git): APP_PASSWORD, META_APP_ID, META_APP_SECRET, optional META_CONFIG_ID.

const G = 'https://graph.facebook.com/v23.0';
const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h } });

/* ---------- session ---------- */
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const cookie = (req, name) => (req.headers.get('cookie') || '').split(/;\s*/).map(c => c.split('=')).find(c => c[0] === name)?.[1];
async function authed(req, env) {
  if (!env.APP_PASSWORD) return false;
  const v = cookie(req, 'rs'); if (!v) return false;
  const [exp, sig] = v.split('.');
  return +exp > now() && sig === await hmac(env.APP_PASSWORD + ':rased', exp);
}
async function sessionCookie(env) {
  const exp = now() + 30 * DAY;
  return `rs=${exp}.${await hmac(env.APP_PASSWORD + ':rased', String(exp))}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * DAY}`;
}

/* ---------- Meta helpers ---------- */
async function gget(path, params = {}) {
  const u = new URL(path.startsWith('http') ? path : G + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u); const d = await r.json();
  if (d.error) throw new Error(d.error.message || 'graph error');
  return d;
}
const ins = (o, name) => { const m = (o.insights?.data || []).find(x => x.name === name); return m ? (m.values?.[0]?.value ?? m.total_value?.value ?? 0) : 0; };

function igRow(m, acct) {
  const t = m.media_product_type === 'REELS' || m.media_type === 'VIDEO' ? 'video' : m.media_type === 'CAROUSEL_ALBUM' ? 'album' : 'photo';
  return { id: 'ig:' + m.id, account_id: acct, type: t, title: (m.caption || '').replace(/\s+/g, ' ').slice(0, 90), permalink: m.permalink || '',
    created: Math.floor(Date.parse(m.timestamp) / 1000), views: ins(m, 'views'), likes: m.like_count || 0, comments: m.comments_count || 0,
    shares: ins(m, 'shares'), saves: ins(m, 'saved'), reach: ins(m, 'reach') };
}
function fbRow(p, acct) {
  const t = /video/.test(p.status_type || '') ? 'video' : (p.full_picture ? 'photo' : 'text');
  return { id: 'fb:' + p.id, account_id: acct, type: t, title: (p.message || '').replace(/\s+/g, ' ').slice(0, 90), permalink: p.permalink_url || '',
    created: Math.floor(Date.parse(p.created_time) / 1000), views: ins(p, 'post_impressions_unique'), likes: p.reactions?.summary?.total_count || 0,
    comments: p.comments?.summary?.total_count || 0, shares: p.shares?.count || 0, saves: 0, reach: ins(p, 'post_impressions_unique') };
}
const IG_F = 'id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count';
const IG_I = 'insights.metric(views,reach,saved,shares)';
const FB_F = 'id,message,created_time,permalink_url,status_type,full_picture,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)';
const FB_I = 'insights.metric(post_impressions_unique)';

// fetch one page; if insights make the whole page fail, retry without them
async function page(acc, after) {
  const ig = acc.platform === 'ig';
  const path = ig ? `/${acc.native_id}/media` : `/${acc.native_id}/published_posts`;
  const base = { access_token: acc.token, limit: '25', ...(after ? { after } : {}) };
  let d;
  try { d = await gget(path, { ...base, fields: (ig ? IG_F + ',' + IG_I : FB_F + ',' + FB_I) }); }
  catch { d = await gget(path, { ...base, fields: ig ? IG_F : FB_F }); }
  return { rows: (d.data || []).map(x => ig ? igRow(x, acc.id) : fbRow(x, acc.id)), next: d.paging?.next ? d.paging.cursors?.after : null };
}
async function upsert(env, rows) {
  if (!rows.length) return;
  const st = env.DB.prepare(`INSERT INTO posts(id,account_id,type,title,permalink,created,views,likes,comments,shares,saves,reach,updated)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) ON CONFLICT(id) DO UPDATE SET views=MAX(views,?7),likes=?8,comments=?9,shares=MAX(shares,?10),saves=MAX(saves,?11),reach=MAX(reach,?12),title=?4,updated=?13`);
  await env.DB.batch(rows.map(r => st.bind(r.id, r.account_id, r.type, r.title, r.permalink, r.created, r.views, r.likes, r.comments, r.shares, r.saves, r.reach, now())));
}

/* ---------- background work (cron every minute) ---------- */
async function work(env) {
  const accs = (await env.DB.prepare('SELECT * FROM accounts').all()).results;
  const t = now(); const hourly = new Date().getUTCMinutes() === 7;
  for (const acc of accs) {
    try {
      if (!acc.archive_done) {                       // archive: a few pages per minute
        let after = acc.cursor || null;
        for (let i = 0; i < 3; i++) {
          const p = await page(acc, after); await upsert(env, p.rows); after = p.next;
          if (!after) break;
        }
        await env.DB.prepare('UPDATE accounts SET cursor=?1, archive_done=?2, last_sync=?3 WHERE id=?4').bind(after, after ? 0 : 1, t, acc.id).run();
      }
      if (hourly || !acc.last_sync || t - acc.last_sync > 3600) {
        const p = await page(acc, null); await upsert(env, p.rows);          // new posts + fresh numbers
        const recent = p.rows.filter(r => r.created >= acc.linked_at - DAY && t - r.created < 7 * DAY);
        const hr = Math.floor(t / 3600) * 3600;
        if (recent.length) await env.DB.batch(recent.map(r => env.DB.prepare('INSERT OR REPLACE INTO snapshots VALUES(?1,?2,?3,?4,?5,?6,?7)').bind(r.id, hr, r.views, r.likes, r.comments, r.shares, r.saves)));
        const f = await gget('/' + acc.native_id, { access_token: acc.token, fields: acc.platform === 'ig' ? 'followers_count' : 'followers_count,fan_count' });
        const fol = f.followers_count || f.fan_count || 0;
        await env.DB.batch([
          env.DB.prepare('UPDATE accounts SET followers=?1, last_sync=?2 WHERE id=?3').bind(fol, t, acc.id),
          env.DB.prepare('INSERT OR REPLACE INTO followers_log VALUES(?1,?2,?3)').bind(acc.id, new Date().toISOString().slice(0, 10), fol)]);
      }
    } catch (e) { console.log('sync error', acc.id, e.message); }
  }
}

/* ---------- Meta login ---------- */
const SCOPES = 'pages_show_list,pages_read_engagement,read_insights,instagram_basic,instagram_manage_insights,business_management';
async function metaCallback(req, env, url) {
  const code = url.searchParams.get('code');
  if (!code || url.searchParams.get('state') !== cookie(req, 'st')) return Response.redirect(url.origin + '/#link-failed', 302);
  const redirect = url.origin + '/auth/meta/callback';
  const short = await gget('/oauth/access_token', { client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: redirect, code });
  const long = await gget('/oauth/access_token', { grant_type: 'fb_exchange_token', client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, fb_exchange_token: short.access_token });
  const pages = await gget('/me/accounts', { access_token: long.access_token, fields: 'id,name,access_token,followers_count,fan_count,instagram_business_account{id,username,name,followers_count}', limit: '100' });
  const t = now(); const stmts = [];
  const add = (platform, id, name, username, followers, token) => stmts.push(env.DB.prepare(
    `INSERT INTO accounts(id,platform,native_id,name,username,followers,token,linked_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
     ON CONFLICT(id) DO UPDATE SET token=?7,name=?4,username=?5,followers=?6`).bind(platform + ':' + id, platform, id, name, username, followers, token, t));
  for (const p of pages.data || []) {
    add('fb', p.id, p.name, '', p.followers_count || p.fan_count || 0, p.access_token);   // page tokens from a long-lived user token do not expire
    const ig = p.instagram_business_account;
    if (ig) add('ig', ig.id, ig.name || ig.username, ig.username, ig.followers_count || 0, p.access_token);
  }
  if (stmts.length) await env.DB.batch(stmts);
  return Response.redirect(url.origin + '/#linked', 302);
}

/* ---------- data for the page ---------- */
async function data(env) {
  const accs = (await env.DB.prepare('SELECT id,platform,name,username,followers,linked_at,archive_done FROM accounts').all()).results;
  const posts = (await env.DB.prepare('SELECT * FROM posts ORDER BY created').all()).results;
  const snaps = (await env.DB.prepare('SELECT post_id,at,views FROM snapshots ORDER BY at').all()).results;
  const fol = (await env.DB.prepare('SELECT * FROM followers_log ORDER BY day').all()).results;
  const counts = Object.fromEntries((await env.DB.prepare('SELECT account_id, COUNT(*) n FROM posts GROUP BY account_id').all()).results.map(r => [r.account_id, r.n]));
  return { accounts: accs.map(a => ({ ...a, posts: counts[a.id] || 0 })), posts, snaps, followers: fol, now: now() };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url); const p = url.pathname;
    if (!p.startsWith('/api/') && !p.startsWith('/auth/')) return env.ASSETS.fetch(req);
    if (p === '/api/health') return json({ ok: true, setup: { password: !!env.APP_PASSWORD, meta: !!(env.META_APP_ID && env.META_APP_SECRET) } });
    if (p === '/api/login' && req.method === 'POST') {
      const { password } = await req.json().catch(() => ({}));
      if (!env.APP_PASSWORD || password !== env.APP_PASSWORD) { await new Promise(r => setTimeout(r, 800)); return json({ ok: false }, 401); }
      return json({ ok: true }, 200, { 'set-cookie': await sessionCookie(env) });
    }
    if (p === '/api/logout') return json({ ok: true }, 200, { 'set-cookie': 'rs=; Path=/; Max-Age=0' });
    if (!(await authed(req, env))) return p.startsWith('/auth/') ? Response.redirect(url.origin + '/#login', 302) : json({ error: 'login' }, 401);
    try {
      if (p === '/api/data') return json(await data(env));
      if (p === '/api/sync' && req.method === 'POST') { ctx.waitUntil(work(env)); return json({ ok: true }); }
      if (p === '/auth/meta/start') {
        if (!env.META_APP_ID) return Response.redirect(url.origin + '/#meta-missing', 302);
        const st = crypto.randomUUID();
        const u = new URL('https://www.facebook.com/v23.0/dialog/oauth');
        u.searchParams.set('client_id', env.META_APP_ID); u.searchParams.set('redirect_uri', url.origin + '/auth/meta/callback'); u.searchParams.set('state', st);
        if (env.META_CONFIG_ID) u.searchParams.set('config_id', env.META_CONFIG_ID); else u.searchParams.set('scope', SCOPES);
        return new Response(null, { status: 302, headers: { location: u.toString(), 'set-cookie': `st=${st}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600` } });
      }
      if (p === '/auth/meta/callback') { const r = await metaCallback(req, env, url); ctx.waitUntil(work(env)); return r; }
      if (p === '/api/unlink' && req.method === 'POST') {
        const { id } = await req.json();
        await env.DB.batch([env.DB.prepare('DELETE FROM snapshots WHERE post_id IN (SELECT id FROM posts WHERE account_id=?1)').bind(id),
          env.DB.prepare('DELETE FROM posts WHERE account_id=?1').bind(id), env.DB.prepare('DELETE FROM accounts WHERE id=?1').bind(id)]);
        return json({ ok: true });
      }
    } catch (e) { return p.startsWith('/auth/') ? Response.redirect(url.origin + '/#link-failed', 302) : json({ error: e.message }, 500); }
    return json({ error: 'not found' }, 404);
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(work(env)); }
};
