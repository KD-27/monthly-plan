# kERNAL

*(formerly Monthly Plan — the repo, folder and web addresses keep that name)*

My personal hub. It started as a single-page, offline daily discipline tracker — modeled on the "System" from *Solo Leveling*. Every day is a quest with assigned tasks, the day locks in at midnight, and failing a task **costs points** instead of just earning none. It's not a neutral habit checklist; the penalty is the point.

## Purpose

Monthly Plan exists to keep one person (its only user) honest about a daily routine — diet, gym, water, sleep, spending, and weight — by scoring each day and turning the run into a visible rank, level, and set of titles. It was built after the previous version's log was silently wiped by Chrome clearing local storage, so the whole architecture is designed around one hard rule: **opening the app must never require a manual step**, or the log goes cold and the habit dies with it.

## Make it yours

You need **Windows**, **Python 3** (from python.org — the server uses only the standard library) and **Chrome** or **Edge**.

1. Fork or download this repository.
2. Copy `config.example.js` to `config.local.js` and edit it:
   - `START` — your day one (`m` is 0-based: January = 0).
   - `TASKS` — your own tasks, icons, groups and points. Each task needs a unique `id`; once you've logged days, keep the ids stable and give new tasks a `since:'YYYY-MM-DD'` date.
   - `WEIGHT_START` / `WEIGHT_TARGET`, `MONEY_BUDGET` — your numbers.
   `config.local.js` is git-ignored, so your settings stay on your machine. Without it the app runs on the examples.
3. Double-click `Monthly Plan.bat` (make a desktop shortcut to it if you like). It starts the local server and opens the app full screen — **F11** switches to a window.
4. Try `index.html?demo=1` to look around with made-up data; it never touches your log.

Sync between devices uses the Firebase project named in `FIREBASE_CONFIG` near the end of `index.html`. To sync your own copy, make your own Firebase project (Google sign-in + Firestore, rules below) and put its config there; to run laptop-only, leave it — nothing syncs until you sign in.

The currency is LKR — to change it, search `index.html` for `LKR`. On macOS or Linux there's no launcher: run `python3 server.py` and open `http://127.0.0.1:8731/index.html`. Your log is written to `data/data.json`, which is git-ignored too.

## Folder layout

```
Monthly Plan/
├── Monthly Plan.bat      launcher (the desktop shortcut runs this)
├── server.py             local server that reads and writes the log
├── index.html            the whole app
├── manifest.webmanifest  makes it installable on a phone (icon, full screen)
├── sw.js                 the phone's offline copy of the app
├── instinct-bridge/      Cloudflare Worker: Claude's MCP connector to the log, and where bank texts come in
├── config.example.js     template for your own settings — copy it to config.local.js
├── config.local.js       (local only — never committed) your day one, tasks, points, targets
├── LICENSE               MIT
├── README.md
├── CLAUDE.md             rules for changing the app safely (read by Claude Code)
├── .gitignore            keeps data/ and every copy of the log out of git
├── .gitattributes        keeps the .bat on Windows line endings
├── data/                 (local only — never committed)
│   ├── data.json         your log on the laptop — kept in step with the cloud copy
│   └── data.backup.json  the previous save, refreshed every time
└── icon/
    ├── icon.ico          app + desktop-shortcut icon
    ├── icon-192.png      large app icon
    ├── icon-512.png      install icon
    ├── maskable-192/512.png  install icon Android can crop to its own shape
    └── favicon-16/32/48.png  window / tab icons
```

Only the app is tracked in git. Your log (`data/`) and your settings (`config.local.js`) are
git-ignored, so they never leave your machine through git. GitHub Pages hosts the app for the
phone; the log reaches it through your private Firestore folder, never through the repo.

## How it runs

- `Monthly Plan.bat` finds a windowless Python (`pyw -3`, then known `pythonw.exe` paths), launches a tiny stdlib-only Python server (`server.py`) on `http://127.0.0.1:8731`, waits for the port, and opens the app full screen (`--start-fullscreen`; F11 toggles back to a window) in its own Chrome (or Edge) app window with a dedicated profile at `%LocalAppData%\MonthlyPlan\chrome` — isolated from normal browsing, so clearing browser data can never touch it.
- `data/data.json` is the laptop's copy of the log — written atomically (temp file + replace) with a rolling backup copy beside it. With sync on, the same log also lives in Firestore and the two are kept in step (see **Phone & sync**). The page pings the server every 20 s; the server shuts itself down 90 s after the pings stop (i.e. once the window closes). If the server is already running, a second launch just reuses it.
- Server API: `GET /api/data` (the log, or `{}` on first run; `503` if the file is locked), `POST /api/data` (atomic overwrite, must be a JSON object), `GET /api/ping` (heartbeat), `POST /api/quit`. Everything else is served as static files from the app folder.
- The page also mirrors the log to `localStorage` (`monthlyPlan.v1`). On load the file on disk wins; the browser copy is only used when the server is unreachable, or once — to seed an empty `data.json` on the first run after the move to disk. Once signed in, the cloud's copy is merged in on top and written back to disk.
- On the phone (served from GitHub Pages, so no server and no `data.json`) the log lives in `localStorage` and Firestore's copy on the device, and syncs through the cloud. Only the launcher's own address (`127.0.0.1` / `localhost`) uses `/api/data`.
- Older versions kept the log next to `server.py`. On startup the server moves any `data.json` still found there into `data/` if it's newer (the copy it replaces becomes the backup), or keeps it aside as `data/data.old-root-<timestamp>.json` if it's older — nothing is ever deleted.
- If Python or the server isn't available, the app falls back to opening as a plain `file://` page backed by `localStorage`, so it still works, just without durable file storage.

## Phone & sync

- **One log, two devices.** Signed in with Google (Settings → Sync, once per device — it stays signed in), every key of the log is its own Firestore document at `users/{uid}/db/{key}`, holding the value as JSON text. A change on one device reaches the other in a second or two. Keys merge one by one: the latest change to a day wins, and a change to a different day never touches it.
- **Offline.** Firestore keeps a copy on the device: the app opens without signal and sends queued changes once it's back online. On the laptop `data/data.json` is still written on every change, as a local backup of the same log.
- **First sign-in on a device.** The cloud's copy wins; keys only that device has are sent up. On the very first sign-in (an empty cloud) the whole log goes up.
- **Settings travel too.** The phone has no `config.local.js` (it is never published), so the laptop sends its settings to `users/{uid}/meta/config`; the phone keeps the latest copy (`localStorage` `monthlyPlan.config`) and restarts once when it changes.
- **Firestore rules** (Firebase console → Firestore → Rules) — each account reaches only its own folder:
  ```
  match /users/{uid}/{document=**} {
    allow read, write: if request.auth != null && request.auth.uid == uid;
  }
  ```
  The web config in `index.html` is not a secret; the sign-in and these rules are what keep the log private.
- **The phone layout.** Under 640 px wide the app turns into pages picked from a bar at the bottom: **Today** (the day sheet, always on today), **Calendar** (tap a day to open it), **Notes**, **Deadlines** (mind maps below them, to look at only — drag to pan, pinch to zoom — and Network at the foot, fully usable: the people window fills the screen, list first, then one person with a **‹ People** back button) and **More** (money, journal, analytics, rank, dark mode, settings). The flip clock stays on the laptop.
- **Installing.** Hosted on GitHub Pages, opened in Chrome on the phone → ⋮ → *Install* (pick *Install*, not *Create shortcut*, if Chrome asks); it then opens full screen from its own icon. `sw.js` keeps an offline copy of the page; the page is fetched fresh whenever there's a connection, so pushed changes arrive on the next open.
- **Claude (MCP connector).** Add the bridge (`instinct-bridge/`, a Cloudflare Worker) to Claude as a custom connector and talk to the log — *"drank 500 ml, went to the gym"*, *"note: call the bank"*, *"deadline thesis draft 20 Oct"*, *"add Devin to my network"*, *"split the 5,030: 1,000 vegetables, 500 tuk-tuk"*, *"how did I do this week?"*. Its 33 tools cover the day, notes, deadlines, mind maps, bank texts and spending categories, the network, German on Duolingo and health from the Fitbit; it writes the same Firestore documents, so the app shows the change live. Every change is logged and can be undone. The connector's address carries its own secret; the bridge's REST API stays read-only. Setup is in `instinct-bridge/README.md`. (It replaced Instinct, the WhatsApp assistant, and its Notion inbox, on 15 Dec 2026.)
- **Bank texts (SMS).** The phone's SMS Forwarder app sends each bank text to the bridge (`POST /api/sms`, with its own key), and the bridge reads it: card purchases, online payments and ATM withdrawals (with the ATM fee) go straight into that day's spending; credit-card bill payments go on that month's Credit card line; SOLO wallet top-ups and reloads are your own money and never count (the reload itself, *SOLO Bill Pmt.*, is spending); money coming in, transfers out and texts it can't read wait to be answered; the card's thank-you text, balance alerts, HNB promotions (the amount in *"bills above LKR 5,000"* is the offer's, not yours), declined payments and foreign-currency-account texts are kept but never counted, and one-time codes are dropped. A refund (*TRANSACTION REVERSAL*, e.g. Uber's double charges) takes its payment back off, even when it comes up to 30 days later; money that goes out and comes back in the same amount within a day (wallet top-ups, reloads) is marked as your own money moving; a card payment in another currency (Netflix in USD) counts as daily spending at that day's exchange rate (approximate for older texts). Answer the waiting ones in 🏦 → **Spending** — one tap: expense, income, card payment or don't count — or tell Claude, which asks about them when you chat. Claude can also give an expense (or a card statement line) its category and split ATM cash as you spend it (*"from the 5,030, 1,000 vegetables and 500 tuk-tuk"*). Every text is listed, counted or not. Tap any text in the list to read it or change what it counted as; the old amount is taken back first. The 🏦 button shows how many are waiting, and opens on Texts when there are any. The top of **Spending** shows what's **in the account**: the balance printed in the newest HNB text for your main account (not the SOLO wallet's), with when that text came in. It's read from the text, not worked out. The reader knows HNB's texts today; others land in the waiting list.
- **Trying it safely.** `?demo=1&cloud=1` syncs the demo's sample data through the real Firebase, to `users/{uid}/demo` — apart from the real log.

## Daily tasks and points

Every scored task adds its points when done and **subtracts** them when missed. Gym days and rest days cap at the same total. The tasks below are the built-in examples (−77 to +77) — your own list, points and dates go in `config.local.js` (see **Make it yours**).

| Group | Task | Points | Notes |
|---|---|---|---|
| All day | Water | 8 | Entered in ml; scored on a curve toward a **3.0 L** target (0 ml = −8, 3000 ml+ = +8) |
| All day | Weigh-in | — | Mondays only; unscored, earns a title instead |
| All day | Money spent | — | Unscored, earns a title instead; big purchases tracked separately |
| Morning | Went to gym | 0 | Checkbox; picks the gym/rest label of tasks with variants and counts toward the weekly gym quota |
| Morning | Morning wash · Brush teeth | 1 each | Hygiene — the A and S rank gates count these |
| Morning | Healthy breakfast | 5 | "Protein before the gym" on gym days |
| Morning | Read for 20 minutes | 5 | |
| Morning | No sugary snacks (morning) | 6 | |
| Morning | Coffee before noon only | 0 | Tracked only — no points either way |
| Afternoon | Balanced lunch | 5 | |
| Afternoon | No sugary snacks (afternoon) | 6 | |
| Afternoon | Walk 8,000 steps | 6 | |
| Evening | Light dinner before 8 PM | 6 | |
| Evening | No junk food | 8 | |
| Night | Night wash · Brush teeth | 1 each | Hygiene |
| Night | No phone in bed | 6 | |
| Night | Sleep 6–8 hours | 12 | Scored on a curve; full points inside 6–8 h, falling off outside it |

Score zones: **Good** 60+, **Moderate** 20–59, **Bad** below 20.

Tasks added mid-run carry a start date (`since`). On days before it they show faded with "—", can't be ticked, and don't count toward that day's score — so adding a task never rewrites past scores.

## Core features

- **Calendar view** — a full month grid, each day colored by score zone (or marked in progress) and washed red by its daily spending: a day with nothing spent stays plain beige, and the month's biggest spending day is the strongest red, so the heavy days show at a glance (hover a day for the amount; big purchases and the card bill aren't included). The spending wash is only a colour: money still never enters the score. The grid has the month's stat tiles in a column on the right (below the card on narrow windows). The cell size is fitted for a six-week month and doesn't depend on the tiles, so every month draws at the same size and position.
- **Day sheet** — tap any day to check off tasks grouped into All day / Morning / Afternoon / Evening / Night, with a live score bar showing the day's total against its max.
- **Journal (📖)** — a book button beside the 🏦 opens a spiral notepad that slides in from the right, one page per day from `JOURNAL_SINCE` (day one by default) to today. Each page has the date, numbered ruled lines for a few sentences — up to 700 characters on every screen (the 701st is refused); 14 lines show at once, and a longer entry scrolls, lines and numbers with it, and a "The day" strip with the score, gym/rest, water and sleep, plus "Open day →". It saves as you type and is never scored. Going forward the page curls up from the bottom and over the spiral, shading as it turns and showing its plain back; going back the page curls down onto the pad; the month arrows riffle through the days in between and land on the same date in that month (clamped to the journal's range). ←/→ or PageUp/PageDown turn pages when not typing. The day sheet has a 📖 button left of "Clear day" that opens the journal on that day (faded and unclickable before the journal's first page). "Clear day" resets the ticks but keeps the note.
- **Water tracker** — a single row: the day's total in ml is directly editable, and a "+ ml" field next to it adds to the running total each time (Enter or +). Bottle icons show progress at **1 bottle = 1 L**, filling fractionally — 2.75 L shows as two full bottles and a three-quarters-full third.
- **Big purchases** — one-off spends logged under Money, outside the daily budget. Click a purchase to edit its amount or note in place; ✕ removes it.
- **Finances drawer (🏦)** — a bank button beside "Day N" in the top bar opens the single place for money, kept apart from the score and from Analytics. It has four tabs; the first two share one month selector (from day one's month through next month), so switching tabs stays on the same month:
  - **Income & card** — log any number of dated income entries (click one to edit, ✕ to remove) and the credit card amount due that month.
  - **Payday to payday.** A month's spending starts on its payday: when the salary comes early (from the 20th of the month before, which already counts it as the next month's income), everything spent from that day on — day spending, big purchases, bank texts and card statement lines — counts for the next month, since that salary pays for it. Days keep their dates; only the month they add up in moves. With no early salary the month is the calendar month. The biggest early income marks the day, so a small transfer on the 26th doesn't move anything. The calendar's Spent tile, the day sheet's month total, the Statement (its chart starts with the carried-in days, and it says the span) and the Spending split all follow it.
  - **Statement** — Income / Out / Left tiles; a "Where it went" bar splitting outflow into daily spending, big purchases, and credit card; the daily spending chart against the `MONEY_BUDGET` line; and a dated statement of income (+) and big purchases (−), with daily spending split by category (see **Spending**) and the card bill as month-wide lines.
  - **Money in from the 25th on is next month's** — a salary paid on the 29th is for the next month, so income dated from the 25th (typed in, or a bank text answered as income) is counted in the next month and keeps its real date ("30 Nov · for Dec" in the list, "Nov 30" on the statement). The ← / → button on an income entry moves it a month either way by hand; a bank text's entry stays linked wherever it goes.
  - **Spending** — one month at a time: what was spent, split by category (Food, Transport, Groceries, Bills & reloads, Subscriptions, Shopping, Gifts, Other), as a thin bar for the split and a row per category with its amount, share and number of payments, largest first; spending typed in by hand rather than from a bank text shows as its own row. Each bank text counted as an expense gets a category from the shop's name when it's plain (Uber → Transport, Uber Eats or a restaurant → Food, Keells/Cargills → Groceries, Dialog/Mobitel reloads → Bills, Netflix/Google/Cloudflare → Subscriptions, flowers → Gifts); anything unclear (ATM cash, an unfamiliar shop) waits under **To tag**, one tap each. Tap any text to change its tag (tap it again to go back to the guess) or give it a description. A refunded payment counts nowhere; a refund whose payment wasn't found comes off its category. Below: texts still to answer, and every bank text of that month. Categories live on the texts (`cat`, `note` in `_sms`) and are read only in the app; the colours are the validated categorical set (`--cat-1…8`). **ATM cash** can be split as it gets spent: tap the withdrawal, type an amount (and what it was, if you like) and tap the category it went on; tap a category with no amount for all of the rest. The fee goes to Other as "ATM fee" by itself. Until every rupee is split the withdrawal stays under **To tag**, and what's left shows as **Cash not yet split** in the bar; ✕ removes a part. Splitting only moves the withdrawal between categories — it counted in full on the day it was taken out. A withdrawal never split counts whole under its one tag. Parts live on the text (`split: [{amt, cat, note?}]` in `_sms`). **On the card** adds the credit card's own spending, which the bank never texts: paste the month's statement lines (or type one in — date, what, amount) and each lands in that month's split with a guessed tag (a restaurant → Food, fees → Other). Payments to the card are left out, and a purchase turned into instalments drops out with its conversion credit — each month's "Instalment Principle" counts instead, named after the card plan with that monthly amount and tagged like that plan's last instalment. Pasting the same lines twice adds nothing; tap a line to retag, describe or remove it. Only the Spending tab counts these; the Statement keeps counting the bill on its Credit card line. They live under `_finance[month].cardLines` (`[{id, date, place, amount, cat?, note?}]`, a credit negative).
  - **Fixed deposits** — a standing list (not monthly) of bank + amount, one card each (two across, one on a phone), with the total across all deposits. A card shows its rate, term, lien and renewal as chips, a bar for how far through the current term it is, the days left and what it pays out. Optionally, as the bank's app shows it: rate, term in months, maturity date, amount at maturity, lien and whether it renews — shown under each deposit, with the total at maturity, the total held as lien and the next maturity date at the top. One with a rate but no maturity date (a money market account) keeps growing, so it shows an estimate of today's value at that yearly rate, less any tax withheld on the interest, since the date of its balance ("Balance on", e.g. a statement date; by default the day it was entered). A deposit past its maturity date is flagged so its renewed balance can be updated. Click one to edit, ✕ to remove. Below the deposits, the **Credit card** — a card of its own (not in the deposit total, and separate from the month's Credit card line, which is what gets paid): the outstanding balance, a bar of how much of the limit is in use (limit − available), the due date with days left, the minimum payment, and its instalment plans (paid / of, per month, what's left). A plan's count moves on by one each month after the card's "As of" date, until the card is updated from the bank's app.
  - **Texts** — bank texts from the phone (see *Bank texts* above): the ones waiting for an answer, then the recent ones with what each counted as. On phones the tabs read Income · Statement · Deposits · Texts.
- **Deadlines** — dated to-dos, kept entirely outside the score. On windows 1280 px or wider a 290 px light-yellow rail on the right edge lists the open ones, soonest first, each with its date and "In N days" / "Due today" / "N days overdue" (overdue cards tint red). Tap a card's circle to mark it completed and it slides out; click the card to edit it. The **+** at the top of the rail opens a drawer to add one (title, due date, optional note; Enter adds) and review the **Open / Completed / Cancelled** lists, where any deadline can be edited, cancelled or reopened. Completing or cancelling only changes the status, so those are kept; **Delete** (two taps — the first arms it, and it calms down again after 3 s) removes one for good, for a deadline added by mistake. A mind map linked to a deleted deadline keeps its boxes and just loses the link. A deadline linked to a mind map shows a **◈ Map** chip that opens it.
- **Mind maps** — the lower half of the deadlines rail, in soft sage, one card per map showing just its name. Both halves of the rail show whole tiles only — each list ends below the last tile that fits, the rest scrolls, and scrolling stops on tiles. **+** starts a map and opens it, fitted to the window: the title in a centre bubble (with the linked deadline's date chip under it), main branches as filled pills in their branch colour, and deeper levels as text resting on tapered branch lines that thin toward the edge. Main branches alternate right and left by their order, so editing deeper never moves a branch to the other side.
- **Network** — the foot of the right column, in dusty blue: one strip showing how many people there are — no names or faces on the home screen. **+** adds a person; tapping the strip opens the people window. On the left, everyone with a search (names, work, tags, notes, contact details and conversations), **All / Friend / Family / Work / Academic / Other** filters and a **Recent / A–Z** sort. In the middle, the window opens on the **network graph**: each person is a blue dot linked to each of their tags (orange dots) and to their kind (an orange ring — Friend, Family, Work, Academic, Other), so people who share a tag gather around it. It drifts gently and is laid out by a small force simulation; drag a node to play with it: the links act as strings under tension, so what it's tied to is towed along in the direction you pull (and what's tied to those, less), swings, and settles when you let go (the forces are `NGF`), drag the background to pan, scroll to zoom, double-click to fit it all again. Hovering a node shows its name (or the tag and how many people carry it) and lights up its links; past 25 people the names hide, and past 40 tags the tag names too (`NG_NAMES_UPTO`, `NG_TAGS_UPTO`) — hover to read one, or zoom in and they come back; Friend / Family / Work / Academic / Other always keep theirs. Labels stay the same size on screen at any zoom. Clicking a tag or a kind filters to those people (again to clear it); the search and filters fade everyone they leave out. **Animate** redraws it: the nodes appear one at a time, outward from the busiest tag, then the links draw themselves. **Centre** (beside it) glides back to the whole network in the middle after you've panned or zoomed away — the same as double-clicking empty space. **3D** (beside Centre; the choice is remembered on that device) shows your people standing in a room — a floor grid that recedes in perspective, the X / Y / Z axes crossing in the middle, and under each person a shadow on the floor with a faint line up to them, so depth and height read as you turn it. Each tag shared by two or more people is a coloured name chip among them, and so are the kinds Family, Work and Academic when two or more people have them (dashed, to tell them from tags; Friend and Other get none — they'd cover nearly everyone). At rest people are just dots — no names. Behind every chip is a sheet, hidden until you look at it: point at (or, on the phone, tap) a tag and only its sheet appears, with its people named (a name with no room under its dot moves beside it, joined by a thin line); point at a person and their name and their sheets appear — they sit on every one, so someone in two groups sits on the dashed line where those sheets cross, someone in three where three meet; a search or filter names whoever it leaves. Sheets that share nobody are pushed apart until they can't touch, so every crossing is real. One-person tags are small grey labels under the name; people with no shared tag or kind float below. It turns slowly until you touch it. Mouse, like a CAD program: right-drag (or middle-drag) turns it, left-drag moves it, the wheel zooms toward the pointer; click a person to open them, a tag to show just its people, a kind to filter to it (again to clear). Phone: one finger turns, two pinch to zoom and move; the first tap shows the sheets, a second tap on the same person or tag opens or filters, a tap on empty space puts them away. **Centre** (or a double-click) faces it again.Clicking a person — in the graph or the list — opens them in a tab beside **Network**; tabs close with × (or a middle-click), and closing the open one goes back to the graph. A person's tab shows: what they do, the kind and any tags (typed with commas between them, e.g. `Royal College, Engineering`; tapping a tag searches for everyone who has it), **About**, **Contact** and **Conversations**. Contact details are typed one per line, kept exactly as typed, and only read into links when shown: a phone number dials (and gets a **WhatsApp** chip when written with a `+` country code), an email opens mail, a website opens in a new window, and `Instagram: @name` / `GitHub: name` / `LinkedIn: name` (also X, TikTok, Facebook, YouTube) link to the profile; anything else shows as text, and every line has **Copy**. A conversation is a date (today by default) and what you talked about — **Add**, or Ctrl+Enter; newest first, each with Edit and Delete. Deleting a person or a conversation takes two taps. Esc leaves an edit, then goes back to the graph, then closes the window. On the phone the window opens on the list, with **See how everyone connects** for the graph (tap a person to open them). The text boxes grow with what's typed. Never scored.
  - **One mode.** Click a box to select it — a soft ring and a small toolbar appear (add child, add sibling, fold, delete; the toolbar sits above or below, whichever hides less). Type to replace its text, or press **Enter / F2**, click it again or double-click to edit with the cursor at the end; **Enter** finishes, **Esc** cancels (a second Esc deselects; with nothing selected, Esc closes). Click the empty canvas to deselect.
  - **Keys while selected:** **Tab** adds a child, **Shift+Enter** a sibling, arrows move the selection (←/→ toward the centre or outward, mirrored on the left), **Delete** removes, **Backspace** removes an empty box, **Ctrl+Z / Ctrl+Y** undo and redo any change. While editing, Tab and Shift+Enter finish and add.
  - **Ticks:** the last boxes on a branch have a tick circle, clickable any time. Ticking fills it, draws the strike-through, then fades the box; when that finishes a branch, the fade climbs toward the centre. Boxes with children show a small done/total count, hidden once the branch is complete.
  - **Folding:** the knob at a branch's outer end (quiet until hover or selection) folds it away and shows how many boxes it hides (+3).
  - **Moving:** drag a box onto another (middle = under it, top/bottom = before/after); it lifts and follows the pointer, a dashed slot shows where it will land and the neighbours make room.
  - **Motion:** boxes and branches glide on a soft spring between layouts (only transform, opacity and the branch shapes animate); a new box grows out of its parent, a deleted one shrinks back into it, folds collapse into the knob. Data always changes first and the picture follows, so undo, quick repeats or closing mid-animation can't leave anything out of sync. Zoom eases toward the cursor, a released pan coasts, **Fit** animates. With *reduce motion* set, all of this becomes short fades.
  The **Deadline** dropdown links the map to one deadline, which becomes the map's main topic — its title in the centre and its date on the centre (the only date on a map). The linked deadline's card shows a **◈ Map** chip that opens it. Maps are saved while they exist; **Delete map** (two taps) removes one for good, and a new map closed without any text is discarded. Never scored.
- **Flip clock** — a 24-hour flip clock (13:05, no AM/PM) under the calendar on the left. Click it and it grows out of its spot into a big flip clock centred on an empty screen (it keeps flipping each minute; with the mouse still, the cursor and hint fade so only the clock shows); click anywhere or press Esc and it shrinks back. The minute card's top half falls to reveal each new minute. It sits outside the calendar's fitted height, so it never shrinks the grid; it shows when there's room below (full screen) and hides itself otherwise.
- **German (Duolingo)** — a tile beside the flip clock shows the Duolingo streak and whether you practised today; tap it for today's XP, the streak, German XP and the last 14 days (✓ practised, ✕ missed). The bridge reads the public Duolingo profile (`DUOLINGO_USER` in `config.local.js`) every 5 minutes — every minute in the last half hour before midnight — and keeps `_duolingo`. A task with `auto:'duolingo'` (here *German (Duolingo)*, +5 / −5, from 15 Dec 2026) ticks itself once today's XP goes up; only today is ever ticked, a streak freeze doesn't count, and you can still tick it yourself. Hide the tile in Settings → Show on screen.
- **Health (Fitbit)** — sleep logs itself. The bridge reads the Google Health API every 5 minutes and keeps `_health`; the night that ended today fills in the Sleep row (minutes asleep, not time in bed; naps don't count) and scores as always. Type a number and yours counts instead. Only today is ever filled, so a night the phone syncs after midnight shows in the panel but not in that day's score. The tile beside German (on the phone: More → Health) shows last night's sleep, resting heart rate and steps; tap it for sleep stages, heart-rate variability, blood oxygen, breathing and 14-day charts, none of them scored. The band syncs through the Google Health app on the phone. Setup is in `instinct-bridge/README.md`; hide the tile in Settings → Show on screen.
- **Settings (⚙)** — a profile bar at the bottom of the notes column shows your name with an initials avatar and a gear. A sun/moon button beside the gear flips between light and dark — the new theme spreads out in a circle from the button you pressed (a View Transition: the browser animates a snapshot of the page, so gradients and all change together; a system-driven switch crossfades, and reduced motion switches instantly). The gear opens Settings: **Sync** (sign in with Google, and whether this device is synced, sending, or offline), **Appearance** (Light — the original look — Dark, or Match system, which follows Windows), **Profile** (your name), **Show on screen** (switch the Notes column, Deadlines, Mind maps, Network, flip clock, German and Health tiles on or off — Deadlines and Mind maps are the two halves of the right column and switch independently, the one left filling the column, with the Network strip at its foot; hiding a part keeps its data, and its space stays empty so the middle of the page never moves), and **Data & backups** (where the log lives, plus the CSV link and Export/Import, moved here from Analytics). With the notes column hidden, a small gear sits in the bottom-left corner. Preferences are saved with the log (so they sync too). On the phone, Settings opens from **More** and leaves out Show on screen and Data & backups, which only mean something on the laptop.
- **Sticky notes** — on windows 1500 px or wider, a 290 px light-orange rail on the left edge holds free-form notes, newest first. **+** starts one; type straight in. A small toolbar (bold, italic, underline, strikethrough, bulleted list) appears while writing, and Ctrl+B/I/U work too. Drag a note by its coloured top bar to move it — the others slide aside to open the slot, and the order is saved. Each note's **···** menu changes its colour (sand, butter, sage, clay, mist) or deletes it (two taps). Notes save as you type; pasting brings in plain text only, and saved HTML is cleaned to those few formatting tags — no images. Never scored.
- **Analytics view** — daily score chart, weekly average with the gym quota table, "Where the points go" per-task breakdown, weight progress, and hydration. (Spending moved to the 🏦 drawer.)
- **Hydration panel** — total water logged all-time and per month, with a line graph of each month's daily ml, a dashed target line (3.0 L), and a dashed line at that month's average.
- **CSV sync** (in ⚙ Settings → Data & backups) — the log can be linked directly to a `.csv` file on disk (e.g. inside a synced Google Drive folder) via the File System Access API, updating on every change, with manual export/import as a fallback. Water is exported as `water_ml`; the journal text goes in a last `note` column, with line breaks folded to spaces.

## Special features (the design signature of this app)

- **Penalty-based scoring, not just completion.** An unchecked task actively subtracts its weight rather than simply not adding. This is deliberate: it mirrors a game system's daily quest penalty, not a forgiving habit tracker. The only exceptions are the 0-point tracked-only items (such as the gym checkbox).
- **Weekly gym quota with a week-level penalty.** Missing the 4-session/week gym target docks the *week's* average by a flat 5 points, without touching or repainting any individual day's score — one bad week can't retroactively wreck days that were actually fine.
- **Dual rank system (Rank vs. Level).**
  - **Rank** (E → D → C → B → A → S, floors at <0 / 0 / 20 / 40 / 60 / 80) is a rolling 7-day average that can rise *or fall*, with a 3-day confirmation before promotion and a 3-day grace period before demotion — so one great or one bad day can't whipsaw it. The top two ranks are gated — a gate caps the rank shown rather than demoting you, and lifts by itself once met:
    - **A** needs a *full hygiene* day (all four hygiene checks done) on at least 5 of the 7 window days.
    - **S** needs full hygiene on all 7 days **and** last week's 4-session gym quota.
    - If `HYG_SINCE` is set, days before it use the older rule (A and S needed only the gym quota), so ranks earned then aren't rewritten. Leave it empty and the hygiene gates apply from day one.
  - **Level** is the permanent record and never falls. XP is the sum of positive day scores; a bad day earns nothing but takes nothing back. Each level costs 40 XP more than the last, starting at 100.
- **Unscored tracks with titles instead of points.** Weekly body-weight and daily spending are deliberately kept *outside* the score — logged, charted, and totaled, but never penalized. Each earns a title instead:
  - Weight (latest weigh-in, toward `WEIGHT_TARGET`): Unforged → Kindled → Tempered → Ironclad → Ascendant.
  - Spending (average over the last 7 logged days, against `MONEY_BUDGET`): Spendthrift → Steward → Warden → Ironpurse → Vaultkeeper.
- **Everything is a pure function of the log.** No derived state (rank, level, titles) is stored anywhere — it's all recomputed from the log on load, so editing a past day is always safe and correctly rewrites everything downstream.
- **Demo mode.** Visiting with `?demo=1` loads sample data from a completely separate storage key — the real log is never read or written while demoing.

## Data & backups

All of these live in the `data/` folder.

The cloud copy (Firestore, one document per key — see **Phone & sync**) holds the same log; these files are the laptop's own copies of it.

- `data.json` — the live log on the laptop. Each day stores its checks, `water` (ml), `sleep` (hours), `money` (LKR), `big` purchases, `gym` (true/false), and `weight` (kg, weigh-in days only), and `note` (the journal page; absent when empty). Monthly income and credit card amounts live under a separate `_finance` key, grouped by month (`"2026-09": { income:[{date, amt, note}], card }`), credit cards under `_cards` (`[{name, last4, limit?, available?, outstanding?, due?, minPay?, asOf, plans:[{note, monthly, paid, of}]}]` — only the last 4 digits are kept), fixed deposits under `_deposits` (`[{bank, amt, asOf?, rate?, tax?, months?, matures?, atMaturity?, lien?, renews?}]` — rate in % a year, `matures` the current term's end as `YYYY-MM-DD`, `lien` the LKR held against it), deadlines under `_deadlines` (`[{id, title, due, note?, status: open|done|cancelled, added, closed?}]`), sticky notes under `_notes` (`[{id, html, color, updated}]`), mind maps under `_mindmaps` (`[{id, root:{id, text, done?, collapsed?, children}, deadline?, updated}]`), the network under `_network` (`[{id, name, role?, kind: friend|family|work|academic|other, tags?:[text], about?, reach:[line], talks:[{id, date, text}], added, updated}]` — `reach` is the contact lines as typed), and bank texts under `_sms`, newest first (`[{id, at, from, date, kind: spend|atm|credit|transfer|cardpay|own|foreign|reversal|unknown|skip, amount?, fee?, place?, how?, why?, status: logged|pending|skipped, as?: daily|income|card|none (big on texts answered before 4 Dec 2026), own?, reversed?, cat?, note?, text}]`, card and account numbers cut to their last 4 digits; a big purchase or income entry made from one carries its `sms` id). UI preferences (theme, name, what's shown) live under `_prefs` (`{theme?: 'dark'|'system', name?, hide:{notes?, deadlines?, mindmaps?, network?, clock?, german?, health?}}`; no theme = light). The theme is also mirrored to `localStorage` (`monthlyPlan.theme`) so the page can apply it before its first paint. Restoring from a CSV keeps all of these.
- `data.backup.json` — automatic previous-copy backup, refreshed on every save.
- `data.corrupt-<timestamp>.json` — only if `data.json` contains invalid JSON is it quarantined here, rather than silently discarded. A file that is merely *locked* for a moment (cloud sync, antivirus) is not treated as damaged: the server retries for ~2.5 s, and if it still can't open it the app says so and leaves `data.json` untouched for that session instead of overwriting it with the browser's copy.
- A linked CSV copy (optional, e.g. on Google Drive) serves as a portable, human-readable spare. Importing an old CSV that only has a `water_bottles` column converts it at 700 ml per bottle.
- **Private companion repo** — personal files that must never be in this public repo live in [`KD-27/kernel-body-private`](https://github.com/KD-27/kernel-body-private) (only the owner can open it). On a new laptop: sign in to GitHub, clone it to a folder outside this one and outside OneDrive, and follow its README. Never copy anything from it into here.

## Code map (for whoever changes this next)

Read `CLAUDE.md` first — it holds the rules for changing the app safely (live data, demo-only testing, the viewport the day sheet must fit, design rules).

`index.html` is one file: a tiny theme script in `<head>`, the CSS (~lines 20–1500, ending with the DARK THEME and PHONE blocks), the markup, then the main inline `<script>` (~lines 1820–6850) and a small `<script type="module">` for Firebase at the very end. CSS and script are both organised in banner-commented sections; the script's, in order:

| Section | What lives there |
|---|---|
| CONFIG | reads `window.MONTHLY_PLAN_CONFIG` from `config.local.js` (or, on the phone, the copy the cloud sent), else neutral examples: `START`, `HYG_SINCE`, `JOURNAL_SINCE`, `LEGACY_GYM_IDS`, the `TASKS` array (id, group, label, points, `since`, gym/rest variants), `MONEY_BUDGET`, `WEIGHT_START` / `WEIGHT_TARGET`; plus fixed tuning: `WATER_TARGET_ML`, `SLEEP_LO/HI/FALLOFF` (6 / 8 / 1.5 h), `GYM_TARGET` / `GYM_PENALTY` (4 / 5), `ZONE_GOOD` / `ZONE_MID` (60 / 20), `FIN_COLORS` |
| DATE HELPERS | local-time date math (no UTC), `key()` → `YYYY-MM-DD` |
| STORAGE | `load()` / `save()`, disk sync via `/api/data` (laptop only), heartbeat, `localStorage` mirror, corrupt-blob rescue |
| CLOUD SYNC | `CLOUD` state, `cloudMerge` (first copy in), `cloudDocs` (changes in), `cloudPush` (changes out), `cloudConfig`, the Sync card |
| DEMO SEED | deterministic sample history for `?demo=1` |
| SCORING | `waterScore`, `sleepScore`, `scoreDay`, `gymWeek` (Mon–Sun weeks), `finalScore` (only for days that have ended) |
| RANK & LEVEL | `RANK_FLOOR`, window/confirm/grace constants, hygiene and gym gates, `TITLE_TRACKS` (spending + weight ladders), `levelState` |
| TABS / CALENDAR | view switching, the month grid, the 🏦 finances drawer, the 📖 journal notepad (`openJournal`, `jrTurn` page flips), and the rank/title detail drawer |
| FLIP CLOCK / GERMAN / HEALTH | the 24-hour clock and its full-screen version; the Duolingo and Fitbit tiles and their panels |
| STICKY NOTES / DEADLINES / MIND MAPS / NETWORK | the two rails (`renderNotes`, `renderDeadlines`, `openDeadlines`), the mind map window (`openMindmap`, `mmLayout`, `mmRender`) and the people window (`renderNetwork`, `openNetwork`, `nwParse`; the graph is `nwGraph`, `ngTick`, `ngAnimate`, the tabs `renderNwTabs`) |
| SETTINGS | `_prefs`, the profile bar, the ⚙ panel, light/dark (`applyTheme`, `setTheme`) |
| DAY SHEET | `openSheet`, `renderSheetBody` and the counters (water, money, weight, sleep) |
| ANALYTICS | charts and panels |
| CSV | File System Access link (handle kept in IndexedDB `monthlyPlanFS`), export / import |
| MISC | toast, demo bar, start-up and the midnight rollover |
| PHONE | `phoneApply` / `phoneTab` (the bottom bar's pages), `renderPMore`; its layout is the PHONE block at the end of the CSS |
| FIREBASE (module) | `firebaseCloud` — sign-in, the Firestore listener and writes, behind the small interface CLOUD SYNC uses; tests hand in `window.MP_CLOUD_TEST` instead |

Other storage keys (kept out of the log on purpose): `monthlyPlan.demo.v1` (demo log), `<store key>.rank` (last rank seen, for the one-time "Rank up / Rank down" toast), `<store key>.cloudUid` (this device has synced with that account before), `monthlyPlan.theme` (the theme, applied before first paint), `monthlyPlan.config` (the phone's copy of your settings), `monthlyPlan.start` (day one, when no `START` is configured), `monthlyPlan.instinct` (the bridge's address and key, this device only).

To add a task: append it to `TASKS` in your `config.local.js` with `since:'YYYY-MM-DD'` (the day it starts counting), then reload. Don't change `pts` on an existing task without a dated rule — past scores are recomputed from the log, so an undated change rewrites history.

## History

| Date | Change |
|---|---|
| 17 Aug 2026 | Day 1 of the plan; daily live use begins. |
| 14 Sep 2026 | Water switched from 700 ml bottles to millilitres (`e.water` is ml); target 3.0 L; bottle icons became 1 L each. |
| 27 Sep 2026 | Four hygiene checks added (score range −82…+82 → −86…+86); A/S rank gates switched to hygiene (+ gym quota for S), applied only from this date. |
| 27 Sep 2026 | Log moved from the app folder into `data/`; folder made a git repo (`main`), with `data/` git-ignored. |
| 1 Oct 2026 | Journal added: 📖 spiral notepad, one page per day from 28 Sep 2026 (`JOURNAL_SINCE`); unscored, stored as `e.note`, exported to CSV as `note`. |
| 2 Oct 2026 | Deadlines added: yellow rail on the right and a ＋ drawer for adding and history; stored under `_deadlines`, never scored. |
| 2 Oct 2026 | Sticky notes added: light-orange rail on the left (≥1500 px), stored under `_notes`, never scored. Calendar cell also fits the room between the rails. |
| 2 Oct 2026 | Side rails widened to 290 px; app opens full screen; 24-hour flip clock under the calendar. |
| 2 Oct 2026 | Repo made public: personal settings moved to the git-ignored `config.local.js`. Focus timer with a growing tree; notes reorder by dragging. |
| 4 Oct 2026 | Mind maps added as the lower half of the deadlines rail, stored under `_mindmaps`, never scored. |
| 5 Oct 2026 | Mind maps redesigned: one mode, tapered branches, spring motion, undo/redo; rails show whole tiles only. |
| 6 Oct 2026 | Settings (profile, show/hide parts, data & backups) under `_prefs`; dark theme; the flip clock opens full screen. |
| 7 Oct 2026 | Sync through Firebase (Google sign-in, Firestore); the log moved to the cloud with `data.json` kept as the laptop's backup. Phone layout and installable app (GitHub Pages, `manifest.webmanifest`, `sw.js`). |
| 14 Oct 2026 | Instinct (WhatsApp) connected through a Cloudflare Worker bridge (`instinct-bridge/`): log, notes, deadlines and mind maps by text or voice, with a change log and undo. |
| 4 Dec 2026 | Bank texts: the phone's SMS Forwarder sends bank SMS to the bridge, which counts purchases and ATM withdrawals as spending and holds the unclear ones for an answer in 🏦 → Texts or through Instinct (`_sms`). |
| 13 Dec 2026 | Network added at the foot of the right column: people, what they do, contact details, and dated conversations, stored under `_network`, never scored. |
| 13 Dec 2026 | Network: people can carry tags ("Royal College, Engineering"); tapping one lists everyone with it. The home-screen strip shows only the count, no names or faces. |
| 13 Dec 2026 | Network opens on a graph of people linked to their tags and kinds (drag, zoom, Animate); people open in closable tabs. |
| 20 Dec 2026 | Network in 3D: shared tags become sheets, people sit where their groups cross (a toggle beside Centre). |
| 26 Dec 2026 | Focus timer removed. |
| 26 Dec 2026 | Health from the Fitbit through the Google Health API: sleep fills itself in, and a tile shows sleep, heart and steps (`_health`). |
| 15 Dec 2026 | German on Duolingo: a tile beside Focus, and a scored German task that ticks itself from the Duolingo profile (`_duolingo`). |
| 15 Dec 2026 | Settings → Instinct AI card removed (Instinct retired; Claude uses the connector). |
| 15 Dec 2026 | Renamed kERNAL (header, tab, phone icon, connector); addresses, repo and data unchanged. |
| 15 Dec 2026 | The bridge became Claude's MCP connector (`/mcp/<secret>`, 30 tools, network included); Instinct and the Notion inbox retired. |

## License

MIT — see `LICENSE`. Fork it, change it, make it yours.
