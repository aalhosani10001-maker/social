# Rased (راصد) — status (reference file: read this first)

Social media analytics for Abdelaziz's WORK accounts (SCHS): Instagram, Facebook Page (linked); TikTok and X later.
Live at https://rased.a-alhosani10001.workers.dev — Cloudflare Worker + D1 (free plan). Installable web app on iPhone.
Repo is PUBLIC (his choice): never commit tokens, keys or real account stats. Real data and tokens live only in Cloudflare D1.
Not a commercial product. Meta app «Rased» (ID 2379869402779189) in development mode under the SCHS business portfolio.

## Files
- web/index.html — the app (Arabic RTL). Views: #overview #archive #live #report (report builder + quick monthly summary) #settings, password gate.
  Demo data only when /api/status does not answer (artifact preview).
- web/report.html — printable report in SCHS identity (purple #31006F, teal #3B9C9E, Almarai), A4 pages.
  Params: k=week|month|quarter|year|custom, a=YYYY-MM-DD_YYYY-MM-DD, b=… + cmp=1 for a chosen comparison (else previous period), pl=ig,fb.
  Buttons: save PDF (print) and PowerPoint (PptxGenJS from jsdelivr, editable tables + native chart).
- server/worker.js — API, Meta login, sync, cron. server/schema.sql — base tables (worker migrates itself: settings key schema_v, now 5).
- .github/workflows/deploy.yml — on push to main (server/, web/, wrangler.toml): creates D1 if missing, applies schema (non-blocking), wrangler deploy.
  Secret CLOUDFLARE_API_TOKEN (whitespace stripped).

## Meta connection
- Facebook Login for Business with Configuration ID 2128096331242895 (stored in settings). Permissions in the configuration:
  pages_show_list, pages_read_engagement, pages_read_user_content, read_insights, instagram_basic, instagram_manage_insights,
  instagram_manage_comments, business_management. All read-only.
- After each connect the worker stores granted permissions (/me/permissions) → settings shows green ✓ or the missing ones.
- Accounts linked: SCHS Facebook Page, Instagram @schsuae.

## Data
- posts: feed posts (ig/fb) + stories (type='story', extra JSON: nav taps/exits, profile_visits, follows, interactions).
- snapshots: per post per half hour (live growth curves). followers_daily: one row per account per UAE day.
- Comments are NOT stored: /api/comments?id= reads them live from Meta when a post is opened.

## Cron (every 30 min: "7,37 * * * *")
migrate → followersDaily (once per day) → stories (live IG stories + insights) → snapshot (8 recent feed posts) → syncStep (archive leftovers).

## Free-plan limits (learned the hard way, 2026-12-06)
- Per invocation: 50 subrequests incl. D1 queries → BUDGET 24 web requests, D1 writes batched with env.DB.batch.
- Daily D1: 5M rows read, 100k rows written. First import (~9,000 posts) hit both. Fixed: partial index idx_posts_pend
  (pending insights), idx_posts_time, no full COUNT per step. /api/data reads all posts (~9k rows) per page/report load — fine.

## Done
- v0.1 demo UI; v0.2 server + Meta login + archive sync; batching/limits fixes; stories capture; post details + live comments;
  shares/sends column and sorting in archive; report builder (weekly/monthly/quarterly/yearly/custom + comparison) with PDF/PowerPoint.

## Next
1. After the daily limit reset: he reconnects (comments permission), sync finishes the last ~167 posts.
2. SCHS logo in report header/cover (needs logo file from him).
3. TikTok (developer app, sandbox), then X (paid reads).
4. Idea from him: a separate production-requests site on the same kind of server (forms from departments, dashboard, statuses, reports).
