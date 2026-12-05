// Rased (راصد) server — Cloudflare Worker + D1.
// Static UI is served from web/ (assets). This file handles /api/* and /auth/*,
// plus an hourly cron that snapshots recent posts and continues archive sync.

const G = 'https://graph.facebook.com/v23.0';
const META_SCOPES = 'pages_show_list,pages_read_engagement,pages_read_user_content,read_insights,instagram_basic,instagram_manage_insights,instagram_manage_comments,business_management';
const BUDGET = 24; // web requests per invocation; D1 calls are batched so the total stays far under the free-plan limit of 50
const INS_PER_STEP = 12; // posts whose insights are fetched per step (keeps each call light on the free plan's CPU limit)

const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h } });
const now = () => Math.floor(Date.now() / 1000);
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = n => b64u(crypto.getRandomValues(new Uint8Array(n)));

async function getS(env, k) { const r = await env.DB.prepare('SELECT v FROM settings WHERE k=?').bind(k).first(); return r ? r.v : null; }
async function setS(env, k, v) { await env.DB.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, v).run(); }

async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 }, key, 256);
  return b64u(bits);
}
async function hmac(env, msg) {
  let sk = await getS(env, 'session_key');
  if (!sk) { sk = rand(32); await setS(env, 'session_key', sk); }
  const key = await crypto.subtle.importKey('raw', enc.encode(sk), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
async function makeCookie(env) {
  const exp = now() + 30 * 86400; const sig = await hmac(env, 'v1.' + exp);
  return `rased=${exp}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`;
}
async function authed(req, env) {
  const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)rased=(\d+)\.([\w-]+)/);
  if (!m || +m[1] < now()) return false;
  return (await hmac(env, 'v1.' + m[1])) === m[2];
}

// ---- Graph helpers with a per-invocation budget ----
function ctx() { return { used: 0 }; }
async function gget(c, url) {
  if (c.used >= BUDGET) throw new Error('budget');
  c.used++;
  const r = await fetch(url); const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) { const e = new Error((d.error && d.error.message) || ('HTTP ' + r.status)); e.graph = true; throw e; }
  return d;
}
const igType = m => m.media_product_type === 'REELS' || m.media_type === 'VIDEO' ? 'video' : m.media_type === 'CAROUSEL_ALBUM' ? 'album' : 'photo';

function upsertStmt(env, p) {
  return env.DB.prepare(`INSERT INTO posts(id,account_id,platform,type,caption,permalink,created_at,views,reach,likes,comments,shares,saves,insights_done,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET caption=excluded.caption,
    likes=excluded.likes, comments=excluded.comments,
    shares=MAX(posts.shares,excluded.shares), views=MAX(posts.views,excluded.views), updated_at=excluded.updated_at`)
    .bind(p.id, p.account_id, p.platform, p.type, (p.caption || '').slice(0, 300), p.permalink || '', p.created_at,
      p.views || 0, p.reach || 0, p.likes || 0, p.comments || 0, p.shares || 0, p.saves || 0, p.insights_done || 0, now());
}
// Run many writes as ONE database call.
async function runBatch(env, stmts) { if (stmts.length) await env.DB.batch(stmts); }
// Run async jobs a few at a time.
async function inGroups(items, n, fn) { for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn)); }

// Instagram media insights: try the full set, fall back to a smaller one.
async function igInsights(c, id, token) {
  for (const m of ['views,reach,saved,shares', 'reach']) {
    try {
      const d = await gget(c, `${G}/${id}/insights?metric=${m}&access_token=${token}`);
      const o = {}; for (const x of d.data || []) o[x.name] = (x.values && x.values[0] && x.values[0].value) || (x.total_value && x.total_value.value) || 0;
      return { views: o.views || 0, reach: o.reach || 0, saves: o.saved || 0, shares: o.shares || 0 };
    } catch (e) { if (e.message === 'budget') throw e; }
  }
  return null;
}

// One step of archive sync for one account (list page + insights for posts missing them).
async function syncAccount(env, c, a) {
  const writes = [];
  try {
    if (!a.archive_done) {
      let rows = [], next = null;
      if (a.platform === 'ig') {
        const d = await gget(c, a.cursor || `${G}/${a.id}/media?fields=id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count&limit=50&access_token=${a.token}`);
        rows = (d.data || []).map(m => ({ id: m.id, account_id: a.id, platform: 'ig', type: igType(m), caption: m.caption, permalink: m.permalink, created_at: Math.floor(Date.parse(m.timestamp) / 1000), likes: m.like_count, comments: m.comments_count }));
        next = d.paging && d.paging.next;
      } else if (a.platform === 'fb') {
        const d = await gget(c, a.cursor || `${G}/${a.id}/published_posts?fields=id,message,created_time,permalink_url,status_type,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)&limit=50&access_token=${a.token}`);
        rows = (d.data || []).map(p => { const st = p.status_type || ''; return { id: p.id, account_id: a.id, platform: 'fb', type: /video/.test(st) ? 'video' : /photo/.test(st) ? 'photo' : /album/.test(st) ? 'album' : 'text', caption: p.message, permalink: p.permalink_url, created_at: Math.floor(Date.parse(p.created_time) / 1000), likes: p.reactions && p.reactions.summary ? p.reactions.summary.total_count : 0, comments: p.comments && p.comments.summary ? p.comments.summary.total_count : 0, shares: p.shares ? p.shares.count : 0 }; });
        next = d.paging && d.paging.next;
      }
      for (const r of rows) writes.push(upsertStmt(env, r));
      writes.push(env.DB.prepare('UPDATE accounts SET cursor=?, archive_done=? WHERE id=?').bind(next || null, next ? 0 : 1, a.id));
      await runBatch(env, writes.splice(0));
    }
    const room = Math.min(INS_PER_STEP, BUDGET - c.used);
    if (room <= 0) return;
    const { results } = await env.DB.prepare('SELECT id FROM posts WHERE account_id=? AND insights_done=0 ORDER BY created_at DESC LIMIT ?').bind(a.id, room).all();
    await inGroups(results, 4, async r => {
      if (c.used >= BUDGET) return;
      if (a.platform === 'ig') {
        const i = await igInsights(c, r.id, a.token);
        writes.push(env.DB.prepare('UPDATE posts SET views=MAX(views,?),reach=?,saves=?,shares=MAX(shares,?),insights_done=1 WHERE id=?').bind(i ? i.views : 0, i ? i.reach : 0, i ? i.saves : 0, i ? i.shares : 0, r.id));
      } else {
        let views = 0, reach = 0;
        for (const m of ['post_media_view,post_impressions_unique', 'post_impressions_unique']) {
          try {
            const d = await gget(c, `${G}/${r.id}/insights?metric=${m}&access_token=${a.token}`);
            for (const x of d.data || []) { const v = (x.values && x.values[0] && x.values[0].value) || 0; if (x.name === 'post_impressions_unique') reach = v; else views = Math.max(views, v); }
            break;
          } catch (e) { if (e.message === 'budget') throw e; }
        }
        writes.push(env.DB.prepare('UPDATE posts SET views=MAX(views,?),reach=?,insights_done=1 WHERE id=?').bind(views || reach, reach, r.id));
      }
    }).catch(e => { if (e.message !== 'budget') throw e; });
  } finally {
    await runBatch(env, writes); // keep whatever was fetched, even if the step stopped early
  }
}

// Indexes that keep reads small (applied once by the worker, in case the deploy step could not).
async function migrate(env) {
  const v = await getS(env, 'schema_v');
  if (v === '5') return;
  if (v !== '3') {
  await env.DB.batch([
    env.DB.prepare('DROP INDEX IF EXISTS idx_posts_pending'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_posts_pend ON posts(account_id, created_at) WHERE insights_done=0'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_posts_time ON posts(created_at)'),
    env.DB.prepare("INSERT INTO settings(k,v) VALUES('schema_v','3') ON CONFLICT(k) DO UPDATE SET v='3'")]);
  }
  if (v !== '4' && v !== '5') { try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN extra TEXT').run(); } catch (e) { /* already there */ } }
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS followers_daily (account_id TEXT, day TEXT, n INTEGER, t INTEGER, PRIMARY KEY (account_id, day))').run();
  await setS(env, 'schema_v', '5');
}

async function syncStep(env, c = ctx()) {
  await migrate(env);
  const out = { errors: [] };
  const { results: accts } = await env.DB.prepare('SELECT * FROM accounts').all();
  const errStmts = [];
  for (const a of accts) {
    if (a.meta && a.meta.startsWith('err:')) continue;
    if (c.used >= BUDGET) break;
    try { await syncAccount(env, c, a); } catch (e) {
      if (e.message === 'budget') continue;
      if (e.graph) { a.meta = 'err:' + e.message.slice(0, 300); errStmts.push(env.DB.prepare('UPDATE accounts SET meta=? WHERE id=?').bind(a.meta, a.id)); }
      else (out.temp = out.temp || []).push(a.platform + ': ' + e.message);
    }
  }
  await runBatch(env, errStmts);
  out.errors = accts.filter(a => a.meta && a.meta.startsWith('err:')).map(b => ({ platform: b.platform, msg: b.meta.slice(4) }));
  const ok = accts.filter(a => !(a.meta && a.meta.startsWith('err:')));
  // Count only pending posts (small, via the partial index); the full total is counted once at the end.
  const pend = await env.DB.prepare(`SELECT COUNT(*) p FROM posts WHERE insights_done=0 AND account_id IN (SELECT id FROM accounts WHERE meta IS NULL OR meta NOT LIKE 'err:%')`).first();
  out.pendingPages = ok.filter(a => !a.archive_done).length; out.pendingInsights = pend.p; out.done = !out.pendingPages && !pend.p;
  if (out.done) out.total = (await env.DB.prepare('SELECT COUNT(*) t FROM posts').first()).t;
  return out;
}

// Once a day: record follower counts so reports can show follower growth.
async function followersDaily(env, c) {
  const day = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10); // UAE date
  if (await getS(env, 'fol_day') === day) return;
  const { results: accts } = await env.DB.prepare("SELECT id, platform, token FROM accounts WHERE meta IS NULL OR meta NOT LIKE 'err:%'").all();
  const writes = [];
  for (const a of accts) {
    try {
      const d = await gget(c, `${G}/${a.id}?fields=${a.platform === 'fb' ? 'followers_count,fan_count' : 'followers_count'}&access_token=${a.token}`);
      const n = d.followers_count || d.fan_count || 0; if (!n) continue;
      writes.push(env.DB.prepare('INSERT OR REPLACE INTO followers_daily(account_id,day,n,t) VALUES(?,?,?,?)').bind(a.id, day, n, now()));
      writes.push(env.DB.prepare('UPDATE accounts SET followers=? WHERE id=?').bind(n, a.id));
    } catch (e) { if (e.message === 'budget') break; }
  }
  await runBatch(env, writes);
  await setS(env, 'fol_day', day);
}

// Instagram stories live only 24 hours and Meta gives no archive of old ones,
// so every run captures the live stories and their numbers while they are still up.
async function stories(env, c) {
  const { results: accts } = await env.DB.prepare("SELECT id, token FROM accounts WHERE platform='ig' AND (meta IS NULL OR meta NOT LIKE 'err:%')").all();
  const writes = []; const t = Math.floor(now() / 1800) * 1800;
  try {
    for (const a of accts) {
      const d = await gget(c, `${G}/${a.id}/stories?fields=id,caption,media_type,permalink,timestamp&limit=50&access_token=${a.token}`);
      await inGroups(d.data || [], 4, async m => {
        let o = {};
        for (const met of ['views,reach,replies,shares,total_interactions,follows,profile_visits', 'views,reach,replies', 'reach,replies']) {
          try { const r = await gget(c, `${G}/${m.id}/insights?metric=${met}&access_token=${a.token}`); for (const x of r.data || []) o[x.name] = (x.total_value && x.total_value.value) || (x.values && x.values[0] && x.values[0].value) || 0; break; }
          catch (e) { if (e.message === 'budget') throw e; }
        }
        const nav = {};
        try {
          const r = await gget(c, `${G}/${m.id}/insights?metric=navigation&breakdown=story_navigation_action_type&access_token=${a.token}`);
          const x = (r.data || [])[0]; const b = x && x.total_value && x.total_value.breakdowns && x.total_value.breakdowns[0];
          for (const it of (b && b.results) || []) nav[String(it.dimension_values[0]).toLowerCase()] = it.value;
          if (x && x.total_value) nav.total = x.total_value.value;
        } catch (e) { if (e.message === 'budget') throw e; }
        const extra = JSON.stringify({ media: m.media_type, interactions: o.total_interactions || 0, follows: o.follows || 0, profile_visits: o.profile_visits || 0, nav, at: now() });
        const views = o.views || o.reach || 0;
        writes.push(env.DB.prepare(`INSERT INTO posts(id,account_id,platform,type,caption,permalink,created_at,views,reach,likes,comments,shares,saves,insights_done,updated_at,extra)
          VALUES(?,?,'ig','story',?,?,?,?,?,0,?,?,0,1,?,?) ON CONFLICT(id) DO UPDATE SET views=MAX(posts.views,excluded.views), reach=MAX(posts.reach,excluded.reach),
          comments=MAX(posts.comments,excluded.comments), shares=MAX(posts.shares,excluded.shares), extra=excluded.extra, updated_at=excluded.updated_at`)
          .bind(m.id, a.id, (m.caption || '').slice(0, 300), m.permalink || '', Math.floor(Date.parse(m.timestamp) / 1000), views, o.reach || 0, o.replies || 0, o.shares || 0, now(), extra));
        writes.push(env.DB.prepare('INSERT OR REPLACE INTO snapshots(post_id,t,views,likes,comments,shares,saves) VALUES(?,?,?,0,?,?,0)').bind(m.id, t, views, o.replies || 0, o.shares || 0));
      });
    }
  } catch (e) { if (e.message !== 'budget' && !e.graph) throw e; }
  finally { await runBatch(env, writes); }
}

// Comments are read live from Meta when you open a post (not stored, so they cost no database space).
async function comments(env, id, after) {
  const p = await env.DB.prepare('SELECT p.platform, a.token FROM posts p JOIN accounts a ON a.id=p.account_id WHERE p.id=?').bind(id).first();
  if (!p) return { error: 'not found' };
  const c = ctx(); const aft = after ? `&after=${encodeURIComponent(after)}` : '';
  try {
    if (p.platform === 'ig') {
      const d = await gget(c, `${G}/${id}/comments?fields=id,text,username,timestamp,like_count,replies.limit(20){id,text,username,timestamp}&limit=40${aft}&access_token=${p.token}`);
      return { items: (d.data || []).map(x => ({ who: x.username ? '@' + x.username : '', text: x.text || '', t: Date.parse(x.timestamp) / 1000, likes: x.like_count || 0, replies: ((x.replies && x.replies.data) || []).map(r => ({ who: r.username ? '@' + r.username : '', text: r.text || '', t: Date.parse(r.timestamp) / 1000 })) })), next: d.paging && d.paging.cursors && d.paging.next ? d.paging.cursors.after : null };
    }
    const d = await gget(c, `${G}/${id}/comments?fields=id,message,from{name},created_time,like_count,comments.limit(20){message,from{name},created_time}&order=reverse_chronological&limit=40${aft}&access_token=${p.token}`);
    return { items: (d.data || []).map(x => ({ who: x.from ? x.from.name : '', text: x.message || '', t: Date.parse(x.created_time) / 1000, likes: x.like_count || 0, replies: ((x.comments && x.comments.data) || []).map(r => ({ who: r.from ? r.from.name : '', text: r.message || '', t: Date.parse(r.created_time) / 1000 })) })), next: d.paging && d.paging.cursors && d.paging.next ? d.paging.cursors.after : null };
  } catch (e) { return { error: e.message, perm: /permission|#10\b|#200|\(#10\)|\(#200\)/i.test(e.message) }; }
}

// Hourly: snapshot recent posts (last 7 days).
async function snapshot(env, c) {
  const t = Math.floor(now() / 3600) * 3600; const writes = [];
  const { results } = await env.DB.prepare(`SELECT p.id,p.platform,a.token FROM posts p JOIN accounts a ON a.id=p.account_id
    WHERE p.created_at > ? AND p.type != 'story' AND (a.meta IS NULL OR a.meta NOT LIKE 'err:%') ORDER BY p.created_at DESC LIMIT 8`).bind(now() - 7 * 86400).all();
  try {
    await inGroups(results, 4, async p => {
      try {
        let v = {};
        if (p.platform === 'ig') {
          const d = await gget(c, `${G}/${p.id}?fields=like_count,comments_count&access_token=${p.token}`);
          const i = await igInsights(c, p.id, p.token) || {};
          v = { views: i.views || i.reach || 0, likes: d.like_count || 0, comments: d.comments_count || 0, shares: i.shares || 0, saves: i.saves || 0 };
        } else {
          const d = await gget(c, `${G}/${p.id}?fields=shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)&access_token=${p.token}`);
          v = { views: 0, likes: d.reactions ? d.reactions.summary.total_count : 0, comments: d.comments ? d.comments.summary.total_count : 0, shares: d.shares ? d.shares.count : 0, saves: 0 };
          try { const ins = await gget(c, `${G}/${p.id}/insights?metric=post_impressions_unique&access_token=${p.token}`); v.views = (ins.data[0] && ins.data[0].values[0].value) || 0; } catch (e) { if (e.message === 'budget') throw e; }
        }
        writes.push(env.DB.prepare('INSERT OR REPLACE INTO snapshots(post_id,t,views,likes,comments,shares,saves) VALUES(?,?,?,?,?,?,?)').bind(p.id, t, v.views, v.likes, v.comments, v.shares, v.saves));
        writes.push(env.DB.prepare('UPDATE posts SET views=MAX(views,?),likes=?,comments=?,shares=MAX(shares,?),saves=MAX(saves,?),updated_at=? WHERE id=?').bind(v.views, v.likes, v.comments, v.shares, v.saves, now(), p.id));
      } catch (e) { if (e.message === 'budget') throw e; }
    });
  } catch (e) { if (e.message !== 'budget') throw e; }
  finally { await runBatch(env, writes); }
}

// ---- Meta login ----
async function metaStart(req, env) {
  const appId = await getS(env, 'meta_app_id');
  if (!appId) return new Response('أدخل رقم برنامج ميتا في الإعدادات أولاً', { status: 400 });
  const state = rand(16); await setS(env, 'meta_state', state);
  const redirect = new URL('/auth/meta/callback', req.url).toString();
  const cfg = await getS(env, 'meta_config_id');
  const perm = cfg ? `config_id=${cfg}` : `scope=${META_SCOPES}`;
  return Response.redirect(`https://www.facebook.com/v23.0/dialog/oauth?client_id=${appId}&redirect_uri=${encodeURIComponent(redirect)}&state=${state}&${perm}`, 302);
}
async function metaCallback(req, env) {
  const u = new URL(req.url);
  const back = msg => Response.redirect(new URL('/#settings-' + encodeURIComponent(msg), req.url).toString(), 302);
  if (u.searchParams.get('state') !== await getS(env, 'meta_state')) return back('err-state');
  const code = u.searchParams.get('code'); if (!code) return back('err-cancel');
  const appId = await getS(env, 'meta_app_id'), secret = await getS(env, 'meta_app_secret');
  const redirect = new URL('/auth/meta/callback', req.url).toString();
  const c = ctx();
  try {
    const t1 = await gget(c, `${G}/oauth/access_token?client_id=${appId}&client_secret=${secret}&redirect_uri=${encodeURIComponent(redirect)}&code=${code}`);
    const t2 = await gget(c, `${G}/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${secret}&fb_exchange_token=${t1.access_token}`);
    try { const pr = await gget(c, `${G}/me/permissions?access_token=${t2.access_token}`); await setS(env, 'meta_perms', JSON.stringify({ t: now(), granted: (pr.data || []).filter(x => x.status === 'granted').map(x => x.permission) })); } catch (e) {}
    const pages = await gget(c, `${G}/me/accounts?fields=id,name,access_token,followers_count,fan_count,instagram_business_account{id,username,name,followers_count}&limit=50&access_token=${t2.access_token}`);
    let n = 0;
    for (const p of pages.data || []) {
      await env.DB.prepare(`INSERT INTO accounts(id,platform,name,handle,token,followers,linked_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET token=excluded.token, followers=excluded.followers, name=excluded.name, meta=NULL`).bind(p.id, 'fb', p.name, p.name, p.access_token, p.followers_count || p.fan_count || 0, now()).run(); n++;
      const ig = p.instagram_business_account;
      if (ig) { await env.DB.prepare(`INSERT INTO accounts(id,platform,name,handle,token,followers,linked_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET token=excluded.token, followers=excluded.followers, name=excluded.name, meta=NULL`).bind(ig.id, 'ig', ig.name || ig.username, '@' + ig.username, p.access_token, ig.followers_count || 0, now()).run(); n++; }
    }
    return back('ok-' + n);
  } catch (e) { return back('err-' + e.message.slice(0, 120)); }
}

async function dataDump(env) {
  const { results: accounts } = await env.DB.prepare('SELECT id,platform,name,handle,followers,linked_at,archive_done,meta FROM accounts').all();
  const { results: posts } = await env.DB.prepare('SELECT id,account_id,platform,type,caption,permalink,created_at,views,reach,likes,comments,shares,saves,extra FROM posts ORDER BY created_at').all();
  const { results: snaps } = await env.DB.prepare('SELECT post_id,t,views FROM snapshots WHERE t > ? ORDER BY t').bind(now() - 8 * 86400).all();
  let followers = [];
  try { followers = (await env.DB.prepare('SELECT account_id, t, n FROM followers_daily ORDER BY t').all()).results; } catch (e) {}
  return { accounts, posts, snaps, followers };
}

async function api(req, env, path) {
  const method = req.method;
  if (path === '/api/health') return json({ ok: true, t: now() });
  if (path === '/api/status') return json({ setup: !!(await getS(env, 'pw_hash')), authed: await authed(req, env) });
  if (path === '/api/setup' && method === 'POST') {
    if (await getS(env, 'pw_hash')) return json({ error: 'already' }, 403);
    const { password } = await req.json(); if (!password || password.length < 8) return json({ error: 'short' }, 400);
    const salt = rand(16); await setS(env, 'pw_salt', salt); await setS(env, 'pw_hash', await hashPw(password, salt));
    return json({ ok: true }, 200, { 'set-cookie': await makeCookie(env) });
  }
  if (path === '/api/login' && method === 'POST') {
    const { password } = await req.json();
    const ok = password && (await hashPw(password, await getS(env, 'pw_salt'))) === await getS(env, 'pw_hash');
    if (!ok) return json({ error: 'wrong' }, 401);
    return json({ ok: true }, 200, { 'set-cookie': await makeCookie(env) });
  }
  if (path === '/api/logout') return json({ ok: true }, 200, { 'set-cookie': 'rased=; Path=/; Max-Age=0' });
  if (!(await authed(req, env))) return json({ error: 'auth' }, 401);
  if (path === '/api/settings' && method === 'GET') return json({ meta_app_id: await getS(env, 'meta_app_id') || '', meta_config_id: await getS(env, 'meta_config_id') || '', meta_secret_set: !!(await getS(env, 'meta_app_secret')), meta_perms: JSON.parse(await getS(env, 'meta_perms') || 'null'), callback: new URL('/auth/meta/callback', req.url).toString() });
  if (path === '/api/settings' && method === 'POST') {
    const b = await req.json();
    if (b.meta_app_id) await setS(env, 'meta_app_id', String(b.meta_app_id).trim());
    if (b.meta_app_secret) await setS(env, 'meta_app_secret', String(b.meta_app_secret).trim());
    if (typeof b.meta_config_id === 'string') await setS(env, 'meta_config_id', b.meta_config_id.trim());
    return json({ ok: true });
  }
  if (path === '/api/data') return json(await dataDump(env));
  if (path === '/api/comments') { const q = new URL(req.url).searchParams; return json(await comments(env, q.get('id') || '', q.get('after'))); }
  if (path === '/api/sync' && method === 'POST') return json(await syncStep(env));
  if (path === '/api/account/delete' && method === 'POST') {
    const { id } = await req.json();
    await env.DB.batch([env.DB.prepare('DELETE FROM snapshots WHERE post_id IN (SELECT id FROM posts WHERE account_id=?)').bind(id), env.DB.prepare('DELETE FROM posts WHERE account_id=?').bind(id), env.DB.prepare('DELETE FROM accounts WHERE id=?').bind(id)]);
    return json({ ok: true });
  }
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    try {
      if (path.startsWith('/api/')) return await api(req, env, path);
      if (path === '/auth/meta/start') return (await authed(req, env)) ? metaStart(req, env) : Response.redirect(new URL('/', req.url).toString(), 302);
      if (path === '/auth/meta/callback') return (await authed(req, env)) ? metaCallback(req, env) : Response.redirect(new URL('/', req.url).toString(), 302);
      return env.ASSETS.fetch(req);
    } catch (e) { return json({ error: String(e.message || e) }, 500); }
  },
  async scheduled(ev, env, ctxw) {
    ctxw.waitUntil((async () => { const c = ctx(); await migrate(env); await followersDaily(env, c); await stories(env, c); await snapshot(env, c); await syncStep(env, c); })());
  }
};
