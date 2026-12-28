# Subdivide Finder (GitHub + Supabase version)

Your own copy of Subdivide Finder, hosted on GitHub Pages, with its data in your Utopian CRM Supabase project (`yahosblylysopbxgztvg`). It works like the claude.ai page:

- **Deals:** screened tracts with numbers, links, Land Portal check, stage, the first-email writer, and the offer tracker.
- **Agent inbox:** live agent replies from Gmail; type the gist and Claude writes the reply.
- **Offers:** a log of the offers you've made.
- **Counties:** queue new searches.

## What's in here

| File | What it does |
|---|---|
| `site/index.html` | The app (one page) |
| `site/sf-adapter.js` | Connects the page to Supabase, Gmail and Claude |
| `site/config.js` | Your settings (Supabase URL and public key, already filled in) |
| `supabase/functions/sf-gmail` | Sends email through Gmail and enforces who may send |
| `supabase/migrations/20261109000000_subdivide_finder.sql` | Creates the `sf_` tables, security rules and live updates. Touches no CRM table |
| `supabase/seed/sf_seed_2026-11-09.sql` | Today's TN search: 1 run, 53 deals, 12 agent emails. **Has agent contacts, so it's git-ignored** |
| `supabase/functions/sf-draft/index.ts` | Edge Function that has Claude write emails (needs an Anthropic API key) |
| `.github/workflows/pages.yml` | Publishes `site/` to GitHub Pages on every push |

On a Mac, files and folders that start with a dot (`.github`, `.gitignore`) are hidden in Finder. Press **Cmd + Shift + .** to show them.

---

## 1. Supabase: create the tables (5 min)

1. Open [supabase.com/dashboard](https://supabase.com/dashboard) → your CRM project → **SQL Editor** → **New query**.
2. Paste all of `supabase/migrations/20261109000000_subdivide_finder.sql` and press **Run**. You should see "Success. No rows returned."
3. New query: paste all of `supabase/seed/sf_seed_2026-11-09.sql` and press **Run**.
4. Check it: run `select count(*) from sf_deals;` and you should get **53**.
5. To let a teammate in, run: `insert into sf_members (email) values ('their@email.com');` They sign in with their CRM login. (Your CRM login and business email are already added in the live database.)

## 2. Supabase: allow the site's address for sign-in links

**Authentication → URL Configuration → Redirect URLs → Add URL:**

```
https://nishrav2-tech.github.io/subdivide-finder/
http://localhost:8000/
```

The site signs you in with your CRM email and password. If you leave the password blank, it emails you a sign-in link instead.

## 3. Supabase: the Claude writing function (5 min)

1. Get an API key at [console.anthropic.com](https://console.anthropic.com) → **API Keys**. Usage is billed there, separately from your Claude plan. Each email is a few cents or less.
2. In Supabase: **Edge Functions → Secrets → Add new secret**: name `ANTHROPIC_API_KEY`, value = your key.
3. **Edge Functions → Deploy a new function → Via Editor**. Name it exactly `sf-draft`, replace the sample code with all of `supabase/functions/sf-draft/index.ts`, then press **Deploy**.

If you'd rather use Terminal (needs the Supabase CLI, `brew install supabase/tap/supabase`):

```bash
cd ~/Downloads/subdivide-finder
supabase login
supabase functions deploy sf-draft --project-ref yahosblylysopbxgztvg
supabase secrets set ANTHROPIC_API_KEY=sk-ant-... --project-ref yahosblylysopbxgztvg
```

## 4. Gmail sending: send agent emails from the site (15 min, once)

Emails go out through the `sf-gmail` Edge Function, which keeps the Gmail sign-in on the server and checks permissions on every send. Only Jay (role `owner` in `sf_members`) can send by default. On the site's **Email access** tab Jay ticks **Can send** for anyone else (their emails go out from Jay's Gmail), and **Own Gmail** if they may connect and use their own Gmail instead.

1. Go to [console.cloud.google.com](https://console.cloud.google.com), signed in as **jay@utopiancapitalinvest.com**, and create a project called "Subdivide Finder".
2. **APIs & Services → Library →** search **Gmail API → Enable**.
3. **APIs & Services → OAuth consent screen (Google Auth Platform)**: App name "Subdivide Finder", support email yours.
   - Audience **Internal** if only @utopiancapitalinvest.com Google accounts will ever connect (no Google review, sign-ins don't expire).
   - Audience **External** if a teammate will connect a personal Gmail with "Own Gmail". Then press **Publish app** (In production). Google shows an "unverified app" warning on sign-in, which is expected; leaving it in Testing makes sign-ins expire every 7 days.
4. **Data access → Add scopes**: `gmail.send`, `gmail.metadata`, plus `openid`, `email`, `profile`. (`gmail.metadata` reads only headers, so replies stay in the same thread; it can't read email bodies.)
5. **Clients → Create client** → Application type **Web application** → **Authorized redirect URIs**:
   ```
   https://yahosblylysopbxgztvg.supabase.co/functions/v1/sf-gmail
   ```
   Create, then copy the **Client ID** and **Client secret**.
6. Supabase dashboard → **Edge Functions → Secrets** → add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` with those two values.
7. On the site, open **Email access** and press **Connect Gmail**, signing in as jay@utopiancapitalinvest.com.

Every draft then shows **Send now** for people allowed to send. **Approve for Claude to send** still works as before.

## 5. GitHub: publish the site (5 min)

1. On github.com (account `nishrav2-tech`): **New repository** → name `subdivide-finder` → Public → Create. Public is fine because no secret is in the repo. The seed file with deal data is git-ignored and never uploaded.
2. Upload the files, either way:
   - **Drag and drop:** on the empty repo page click **uploading an existing file**, then drag in `site`, `supabase` and `.github` (show hidden files first with Cmd + Shift + .), `.gitignore` and `README.md`. **Do not drag in `supabase/seed`.** Commit.
   - **Terminal:**
     ```bash
     cd ~/Downloads/subdivide-finder
     git init -b main
     git add .
     git commit -m "Subdivide Finder"
     git remote add origin https://github.com/nishrav2-tech/subdivide-finder.git
     git push -u origin main
     ```
3. Repo → **Settings → Pages → Build and deployment → Source: GitHub Actions**.
4. **Actions** tab: wait for the green check (about 1 minute). Your site is live at **https://nishrav2-tech.github.io/subdivide-finder/**.

Every later change to `site/` goes live on push. To try it on your Mac first: `cd site && python3 -m http.server 8000`, then open http://localhost:8000 (don't double-click the file; `file://` blocks Supabase).

## 6. The county queue

When you add counties on the **Counties** tab, a run is saved in `sf_runs` with status `queued`. The scheduled Claude task (12:47, 4:47 and 8:47 PM Central, Mac on and Chrome open) or "run the queue" in chat picks it up, runs the full Zillow/Redfin/CRM/Land Portal pipeline, and writes deals back to `sf_deals`. It never sends email; you send from the site.

Once this site is live, tell Claude to "switch Subdivide Finder to Supabase". The scheduled task then reads and writes these tables, not the claude.ai page, so there's one source of truth.

## Troubleshooting

- **"This account can't use Claude drafting"**: your sign-in email isn't in `sf_members` (step 1.5), or the `sf-draft` function isn't deployed.
- **Connect Gmail says Gmail isn't set up**: the `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` secrets are missing (step 4.6). **Google says redirect_uri_mismatch**: the redirect URI in step 4.5 doesn't match exactly.
- **Blank page after sign-in**: open the browser console (Cmd + Option + J) and check for a red error, usually a typo in `config.js`.
- **Sent emails** appear in your Gmail Sent folder, threaded with the agent's emails. The signature comes from `SIGNATURE_TEXT` in `config.js`, because Gmail's API doesn't add your Gmail signature.

## The exit calculator uses the CRM's code

`site/crm-calc.js` reads the Markets functions (`mkCalcRows`, `mkPpaNear`, `mkVelocity`, `mkVelCfg`) out of the live CRM page (team.utopiancapitalinvest.com) each time the site opens. There is no copy of the math here: change it in the CRM and this site follows. If one of those functions is renamed or removed in the CRM, the calculator shows an error instead of old numbers; update `ROOTS` in that file.
