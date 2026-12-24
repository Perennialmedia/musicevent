# Perennial Live Sessions: song requests

A live song-request portal **designed, built and run by Perennial Media**. Perennial Media hosts live music nights at partner venues; the first venue is **Ichi Coffee Co.**

Guests scan a QR code, search for a song and request it, or vote for songs others have already requested. The manager sees the requests ranked by votes, checks whether the singer knows each song, and decides what plays next. Every open screen updates live.

It runs **free**: the pages are hosted on **GitHub Pages** and the data lives on **Supabase** (free plan). Song search uses the free **iTunes Search API**, which needs no key.

## The pages

| Page | Who uses it | What it does |
|---|---|---|
| `index.html` | Guests (from the QR code) | Search songs, browse the song list, request, vote, see *Now playing* / *Up next* / *Most requested* |
| `dashboard.html` | Manager (password) | Ranked requests, **Singer knows it** / **Play now** / **Skip**, open/close requests, **Song list** pop-up, settings, reset |
| `organizer.html` | Organizer (own password) | Send instructions that **pop up on the manager’s dashboard** with a chime; see when the manager has read each one; live view of what’s playing |
| `stage.html` | TV or projector at the venue | Big *Now playing*, *Up next*, top requests and a large QR code |
| `poster.html` | Print it | A5 table card with the QR code (dark or ink-saver version) |

## How it works

```
Guest phones ──(request / vote)──▶ Supabase database ──(live update, <0.5 s)──▶ every open screen
      ▲                               (rules: 1 vote per phone per song,         (guest pages, dashboard,
      └── page files from GitHub Pages  only managers change status)               stage screen)
```

* **One vote per phone per song.** Each phone gets a random ID stored on it. Requesting a song someone already asked for counts as a vote.
* **Duplicates merge.** "Tum Hi Ho", "TUM HI HO!" and `Tum Hi Ho (From "Aashiqui 2")` are the same song.
* **One new request per minute.** Each phone can add one new song, then waits 60 seconds before adding another. A countdown shows on the phone. Voting is never limited. (Change the seconds, or set an optional total cap, in **Settings**.)
* **Song list.** The dashboard's **Song list** button opens a pop-up where the manager adds songs the singer can play: search and tap **+ Add**, type one in, or paste many at once. Two switches:
  * **Show the song list to guests:** guests get a **Browse the song list** button and see these songs first in search.
  * **Guests can only request songs from this list:** hides the general song search, for a fixed repertoire.
* Requests not on the song list are tagged **Ask the singer** on the dashboard. When you press **Singer knows it**, the song is added to the song list automatically.
* **Statuses:** pending → *Up next* (approved) → *Now playing* → *Played*, or *Skipped*. Guests who request a skipped song see "Not tonight".
* **Reliable for long events.** Changes are pushed live to every phone. As a safety net each phone also asks the server "what changed since my last check?" every 12 seconds (every 4 seconds if live updates drop), which returns only changed songs, so a missed live message is repaired within seconds and data use stays tiny. Deleting songs or resetting makes every phone reload. If a phone loses its connection it shows *Reconnecting…* and catches up as soon as it is back online.
* **Tested under load:** 100 simulated phones, each requesting a song every minute and voting twice a minute for 3 minutes, plus 100 requests at the same second: zero errors.

---

## Setup (about 20 minutes, one time)

### 1. Create the Supabase project (free)
1. Go to [supabase.com](https://supabase.com), sign in, and click **New project**.
2. Pick the region closest to the venue (for India: **Mumbai, ap-south-1**). Save the database password somewhere safe.

### 2. Create the database
1. In the project, open **SQL Editor → New query**.
2. Paste the whole of [`supabase/schema.sql`](supabase/schema.sql) and press **Run**. You should see "Success". It is safe to run again.

### 3. Create the manager login (password only)
The dashboard asks only for a **password**. Behind the scenes it signs in as one fixed account, `manager@perennialfilms.in` (set as `MANAGER_EMAIL` in `js/config.js`). The setup script in step 2 already marks that email as the manager.
1. **Authentication → Users → Add user → Create new user.**
2. Email: `manager@perennialfilms.in`. Password: whatever the manager will type. Tick **Auto confirm user**. No email is ever sent to this address.
3. Recommended: **Authentication → Sign In / Providers → turn off "Allow new users to sign up"**.

To change the password later: **Authentication → Users → the manager user → Reset password**, or delete the user and create it again.

### 4. Connect the site to Supabase
Already done in [`js/config.js`](js/config.js) for project `iqcjxcnjbqzdjslaefrh`, along with the Perennial Media links. Fill in Ichi Coffee Co.'s Instagram under `CLIENT` if you want it shown.
*The publishable key in that file is meant to be public. The database rules protect the data. Never put the **secret / service_role** key in this repository.*

### 5. Publish on GitHub Pages
1. Push to the `main` branch.
2. On GitHub: **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `(root)` → Save**.
3. After a minute the site is live at `https://perennialmedia.github.io/musicevent/` (the repository now lives at github.com/Perennialmedia/musicevent).
   (If you use a custom domain, put it in `PUBLIC_URL` in `js/config.js` so the QR code points there.)

### 6. Prepare the event
1. Open `…/dashboard.html` and type the manager password. This is the manager's link; guests never see it.
2. **Settings:** set the event name and the singer's name.
3. **Song list:** add the singer's songs (search and **+ Add**, or paste one per line as `Title - Artist`), and choose the two switches.
4. Open `…/poster.html`, press **Print**, and put the cards on the tables.
5. On the TV or projector, open `…/stage.html` and click **Full screen**.

### Updating to a new version
When the site is updated, run [`supabase/schema.sql`](supabase/schema.sql) again in the Supabase **SQL Editor** (paste all, **Run**). It upgrades the database in place and keeps your requests, song list and settings.

File links carry a version number (`?v=11`) so phones always load the newest files. When you change the code, raise that number everywhere (search for `?v=`).

---

## Event-day checklist
- [ ] **The day before:** open the Supabase dashboard. Free projects **pause after 7 days without activity**; if it is paused, press **Restore**.
- [ ] Do a test run with 5 to 10 phones, then **Settings → Reset requests** to clear the test data.
- [ ] Keep the dashboard on a charged tablet or laptop, with a **backup mobile hotspot**.
- [ ] Turn off auto-lock on the stage-screen device (the page also asks the screen to stay awake).
- [ ] Toggle **Requests open / paused** on the dashboard during breaks or the last song.

## Organizer messages
1. Open `…/organizer.html` and sign in with the **organizer password** (the manager's password also works there as a backup).
   * One-time setup: in Supabase, **Authentication → Users → Add user**, email `organizer@perennialfilms.in`, the organizer's own password, tick **Auto confirm user**. (`schema.sql` already gives this account the organizer role.)
   * The organizer login can only send and read messages. It cannot open the dashboard or change requests, the song list or settings.
2. Tap a quick message (e.g. *Last song in 5 minutes*) or type one, optionally switch on **Urgent**, and press **Send to manager**.
3. It reaches the manager dashboard at once with a chime:
   * **Normal:** a notification card in the top-right corner (top of the screen on phones). It does not block anything and stays until the manager taps **Got it ✓**.
   * **Urgent:** a big pop-up in the middle with a red border and a repeated chime, which must be acknowledged. Several urgent messages queue up (“1 of 2”).
4. The manager taps **Got it ✓**; the organizer’s list changes from *Waiting for manager…* to *Seen ✓* with the time.
5. Messages are staff-only: guests can never read them. **Messages** on the dashboard shows the history; **Clear history** on the organizer page deletes it.

The manager should tap the dashboard once after opening it, because browsers only allow sound after a tap.

## How the manager uses the dashboard
1. **Requests** (right side) are sorted by votes. Filter by **On setlist** or **Ask the singer**.
2. For a song tagged *Ask the singer*, check with the singer, then press **Singer knows it** (it moves to *Up next*) or **Skip**.
3. Press **Play** on the *Now playing* card (or **Play now** on any song). Guests and the stage screen see it right away.
4. When the song ends, press **Done, mark played**, or press **Next: …** to go straight to the next one.
5. **Settings → Add a song yourself** puts a song straight into *Up next*.

---

## Song search: which free option, and why
**Chosen: Apple iTunes Search API.** It is free, needs no account or key, works directly from the browser, has strong **Bollywood / Indian** coverage (searching the India store, `SEARCH_COUNTRY: 'IN'`), and returns album artwork.

| Option | Free | Key needed | Works from a static site | Bollywood coverage | Notes |
|---|---|---|---|---|---|
| **iTunes Search API** ✅ | Yes | No | Yes | Very good | About 20 searches per minute **per IP address** |
| Spotify Web API | Yes | Yes (client secret) | No, needs a small server (e.g. a Supabase Edge Function) | Excellent | Best catalogue, more setup |
| MusicBrainz | Yes | No | Yes | Weak for Indian music | 1 request per second |
| Deezer API | Yes | No | Not directly (browser blocks it) | Good | Needs a proxy |

**Limits and fallbacks:** Apple allows roughly 20 searches a minute per internet connection. Guests on mobile data each have their own allowance, but phones on the same café Wi-Fi share one. To stay well within the limit, the page waits until typing pauses, caches repeated searches, and only searches after 2 letters. If the search is ever slow or blocked, guests still see the singer's setlist and songs already requested, and can **request any song exactly as typed**, so requests always work. If you later want Spotify search, it can be added through a Supabase Edge Function without changing the rest of the app.

## Free plan limits (Supabase)
About 200 phones connected live at the same time and 2 million live messages a month, which is plenty for a café night. Data stays tiny, far below the 500 MB database limit. Check [supabase.com/pricing](https://supabase.com/pricing) for current numbers.

## Fair voting
Votes are limited to one per phone per song. Someone who deliberately clears their browser data or uses a private window can vote again, which is the same with any no-login voting system. The manager makes the final call, so a suspicious spike can simply be skipped.

## Files
```
index.html, dashboard.html, stage.html, poster.html   the four pages
css/app.css            shared dark theme (Perennial Media "Darkroom" palette)
js/config.js           ← your settings (Supabase keys, links)
js/common.js           live data, helpers, QR code
js/crowd.js            guest page
js/dashboard.js        manager dashboard
js/stage.js            stage screen
js/songsearch.js       iTunes search
supabase/schema.sql    database tables, rules and functions (run once)
vendor/                supabase-js and qrcode-generator (bundled so nothing depends on a CDN on the night)
fonts/                 Big Shoulders Display + Hanken Grotesk (SIL Open Font License)
assets/                Perennial Media logos, favicon and share image; Ichi Coffee Co. mark (venue)
```

---
Built by **Perennial Media**: content creation · social media management · performance marketing · web development.
