# kERNAL (formerly Monthly Plan) — working notes for Claude

The app shows the name kERNAL (small k on purpose). The repo, folder, web addresses, Worker and
storage keys keep the old monthly-plan names — renaming them breaks the phone app, SMS Forwarder
and the Claude connector.

A single-user daily discipline tracker in daily live use since 17 Aug 2026. See README.md for
features, scoring, and folder layout. This file is the rules for changing it safely.

## Real data is live
- `data/data.json` is the user's actual log. It is git-ignored — never commit it, never
  hand-edit it without first copying it to a backup, and never test against it.
- Personal settings (day one, `TASKS`, points, rule dates, weight, budget) live in
  `config.local.js` — git-ignored, never commit it. `index.html` holds only neutral examples.
  Change the user's tasks or points in `config.local.js`, never in `index.html`, and keep
  the never-rewrite-history rules below when you do.
- Test only with `index.html?demo=1` (separate storage key; nothing touches disk). Real-data
  checks must be read-only.
- The log is also live in Firestore (`users/{uid}/db`), synced to the user's phone. A bad write
  there reaches every device — test sync only with a fake (`window.MP_CLOUD_TEST`, see README)
  or `?demo=1&cloud=1` (sample data, kept under `users/{uid}/demo`).
- `instinct-bridge/` writes the real Firestore log when deployed with `COLLECTION = "db"`. Test it
  against a fake Firestore (import `src/index.js`, mock `fetch`), or deployed with
  `COLLECTION = "demo"`. Its scoring copies the app's SCORING — change both together and check
  they agree on the demo days.
- `desk/card.py` (the question card on the Windows desktop) writes the real log through the bridge's `/api/desk`. Test it with
  a fake bridge and `KERNAL_DESK` set to a throwaway folder. The user's questions are in `desk/questions.local.json`
  (git-ignored): change wording and times there. The running card keeps old code until it is closed and started again.
- The app is served by `server.py` on `127.0.0.1:8731` (started by `Monthly Plan.bat`). After
  changing `server.py`, the running server keeps the old code until the app window is closed
  and reopened — tell the user.

## Verifying changes
- UI changes: drive headless Chrome over DevTools (`--remote-debugging-port`) against
  `?demo=1`, use a throwaway `--user-data-dir`, measure, screenshot, then close it.
- Phone: under 640 px the PHONE layout takes over (S25 ≈ 360×780 CSS px). Check phone changes
  at that size, in both themes, with touch emulation.
- The user's display is 125% scaled: viewport ≈ 1536×795 CSS px. The day sheet must fit that
  without scrolling.
- Syntax-check the inline script after edits (extract `<script>` and `new Function(...)`).

## Design rules the user has set
- Daily friction is the constraint: one row per thing, fewest taps, no import/confirm steps.
- Penalties are the point (Solo Leveling "System"): missed tasks subtract; don't soften that.
- Never rewrite history. A task added mid-run gets `since:'YYYY-MM-DD'` (faded and unscored
  before it); rank rules changed on a date apply only from that date.
- Money never enters the score. All money entry and reading lives in the 🏦 drawer, except the savings target: a tile beside the calendar with its own pop-up (the user's choice; keep the drawer at four tabs). The wish list is the tile under it, the same way, and only to look at: the user doesn't want to edit it there, Claude keeps it.
- Charts: validated categorical colours only (see `FIN_COLORS`); no dual axes.
- Body-check photos are private: only `server.py` reads them, from a folder outside this repo. Never commit, store in `DB`, sync or publish them, and test with made-up pictures (`KERNAL_BODY`). Never show a fat percentage for one body area.
- Health page: no overall 0–100 score, no grading of one night's sleep stages, and every range says whether it is expert advice, typical, or the user's own normal.
- Two themes: light (the original) and dark (`:root[data-theme="dark"]`). Style with the CSS
  variables (`--surface`, `--ink`, `--good-ink`, `--hover`, `--on-ink`, …), not fixed hex; anything
  that must carry its own colour needs a matching rule in the DARK THEME block. Check both.

## Code gotchas
- Chrome builds an `--app` window's icon from the 16 px favicon and stretches it, so `server.py` (`keep_icon_sharp`) hands
  Windows `icon.ico` itself, with the name, icon and start command (`server.py --open`) that a taskbar pin copies. After changing the logo, export every size from `icon/logo.svg` and raise the `?v=` on the icon links.
- `DB` is keyed by `YYYY-MM-DD` day entries plus reserved keys `_finance`, `_deposits`, `_bills` (bills coming up), `_wishes` (the wish list, in order), `_deadlines`, `_notes`, `_mindmaps`, `_network`, `_sms`, `_cards`, `_duolingo`, `_health`, `_healthraw` (14 days of Fitbit curves), `_body` (weekly body checks: numbers and ranking) and `_prefs`.
- Bank texts (`_sms`) are counted in two places that must agree: `smsEffect`/`smsAnswer` in index.html and
  `effects()` in `instinct-bridge/src/money-texts.js`. Change both together. So are the spending categories:
  `SPEND_CATS`/`CAT_RULES`/`cashSplitAdd` in index.html and their copies in `money-texts.js`.
  Also in both: `onCredit` (bought on the credit card: spent on its day, but out of the bank only with the bill) and
  `fdNow`/`savingsOn` (a savings balance grown to a day).
  Anything that walks `Object.keys(DB)` must skip non-day keys with `isDayKey(k)`.
- `e.water` is millilitres (converted from 700 ml bottles on 14 Sep 2026).
- Per-day max score comes from that day's scored parts, not the global `MAX_POINTS`.
- Keep the README current when behaviour changes.
