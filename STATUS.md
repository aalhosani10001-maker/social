# Rased (راصد) — status

Social media analytics for Abdelaziz's WORK accounts (SCHS): Instagram, X, Facebook Page, TikTok.
Not a commercial product (decided 2026-12-05) — apps stay in platforms' development/sandbox mode, no app review.
Repo is PUBLIC (his choice): never commit tokens, keys, client data or real account stats.

## Core idea
- Archive analysis: every old post with its final totals (views, likes, comments, shares, saves) → by year, type, day×hour, top posts.
- Live tracking: posts published after linking get an hourly snapshot → growth curve, first hour / 24h, vs. archive average, "spreading" alert.
- Monthly report: summary sentence, KPIs vs previous month, top 3, per platform, recommendations, copy text.

## Files
- web/index.html — v0.1 demo UI (Arabic RTL, Western digits, fake seeded data). Views by hash: #overview #archive #live #report.
- server/ — (next) Cloudflare Worker: OAuth per platform, D1 database, hourly cron snapshots, JSON API for web/. Secrets via `wrangler secret`, never in git.

## Platform notes (checked 2026-12-05)
- Instagram + Facebook Page: one Meta developer app. IG media insights: `views`, reach, likes, comments, saved, shares; `impressions` gone for media after 2024-07-02.
- TikTok: Display API /v2/video/list (public videos, newest first) with view/like/comment/share counts; sandbox for own accounts.
- X: pay-per-use; owned reads $0.001/resource.

## Next
1. He creates: Cloudflare account, Meta developer app, TikTok developer app, X developer (credits).
2. Build server/ (Worker + D1 schema: accounts, posts, snapshots) and switch web/ from demo data to API.
