# The bridge — Claude's connector to the log

A Cloudflare Worker that lets Claude read and change the kERNAL (formerly Monthly Plan) log, as an **MCP
connector**: *"drank 500 ml, went to the gym"*, *"note: call the bank"*, *"deadline thesis draft
20 Oct"*, *"add Devin to my network, school friend, Royal College"*, *"split the 5,030 from the
ATM: 1,000 vegetables, 500 tuk-tuk"*, *"how did I do this week?"*. It is also where the phone's
bank texts come in.

```
Claude ─MCP over HTTPS (/mcp/<secret>)─▶ this Worker ─service account─▶ Firestore ─live─▶ the app
SMS Forwarder ─POST /api/sms + its own key─┘
```

The Worker holds a Google service-account key (as encrypted Worker secrets), signs its own
short-lived access token with Web Crypto, and reads and writes the same Firestore documents the
app syncs (`users/{uid}/db/{key}`, the value as JSON text in `j`). The app's listener picks the
change up within a second or two, on the phone and the laptop.

(The folder and Worker keep the name *instinct-bridge*: it was first built for Instinct, the
WhatsApp assistant. Instinct and the temporary Notion inbox it wrote through were retired on
15 Dec 2026.)

## The MCP connector

`src/mcp.js` answers MCP (Streamable HTTP, stateless JSON) at
`https://<worker>.workers.dev/mcp/<MCP_SECRET>`. The secret in the address is the key — the
connector needs no sign-in, so treat the whole address like a password. Claude Code can also use
`https://<worker>.workers.dev/mcp` with the header `Authorization: Bearer <MCP_SECRET>`. With no
`MCP_SECRET` set, or the wrong one, `/mcp` answers 404 like any unknown page.

It offers 39 tools, each one of the REST actions below (same rules, change log and undo):

| Area | Tools |
|---|---|
| The day | `get_summary`, `get_day`, `get_days`, `list_tasks`, `log_day` |
| Notes | `list_notes`, `add_note`, `edit_note`, `delete_note` |
| Wish list | `list_wishes`, `add_wish`, `edit_wish`, `delete_wish` |
| Deadlines | `list_deadlines`, `add_deadline`, `edit_deadline`, `delete_deadline` |
| Mind maps | `list_mind_maps`, `get_mind_map`, `create_mind_map`, `edit_mind_map`, `delete_mind_map` |
| Money | `list_money_texts`, `answer_money_text`, `tag_spending`, `split_cash`, `update_savings` |
| Network | `list_people`, `get_person`, `add_person`, `update_person`, `add_conversation`, `edit_conversation` |
| German | `get_german` |
| Health | `get_health`, `get_night`, `connect_health` |
| Safety | `recent_changes`, `undo` |

The server's instructions (sent when Claude connects) say how the app works: missed tasks
subtract, money never enters the score, days can't be logged ahead, and bank texts already count
card purchases and ATM withdrawals — so a spend Claude hears about is checked against them first.

**The read-only switch guards only the REST door.** `READ_ONLY = "1"` still refuses every REST
change; the connector can change the log, since only its secret opens it.

**Add it to Claude.** Settings → Connectors → *Add custom connector* → paste the address with the
secret → leave the OAuth fields empty. Any Claude app that takes custom remote MCP connectors can
use it. For Claude Code: `claude mcp add --transport http monthly-plan https://<worker>/mcp/<MCP_SECRET>`.

**Cut it off.** `npx wrangler secret put MCP_SECRET` with a new value — the old address stops
working at once.

## Health from the Fitbit (`src/health.js`)

```
Fitbit ─▶ Google Health app (phone) ─▶ Google ─Google Health API─▶ this Worker ─▶ _health, and today's sleep
```

Every 5 minutes the cron reads sleep, steps, resting heart rate, heart-rate variability, blood oxygen
and breathing. Today's `sleep` is filled in from the night that ended today, unless a number was typed
by hand; a past day is never changed. It only reads: the three scopes are all `.readonly`.

**Set it up once**
1. Google Cloud console → a project of its own → enable **Google Health API**.
2. Google Auth Platform → consent screen: *External*. Branding: homepage `https://<worker>.workers.dev/health/about`,
   privacy policy `…/health/privacy` (the Worker serves both). Then **Publish app** (Audience). In *Testing*, Google
   ends the connection every 7 days. Unverified is fine for your own account; Google shows a warning.
3. Clients → *Web application* with the redirect address `https://<worker>.workers.dev/health/callback`.
4. `npx wrangler secret put` for `HEALTH_CLIENT_ID`, `HEALTH_CLIENT_SECRET` and `HEALTH_REDIRECT` (that same address).
5. Ask Claude to *connect Google Health* (`connect_health`), open the link, tick every box, press **Connect**.

`src/health-detail.js` runs in a minute of its own (every 5 minutes, one day per run: today, and the three days before it in turn).
It reads the raw streams — heart rate, steps by the minute, sleep stages, restless moments (`shortAwakenings`), HRV, oxygen, breathing by stage, skin temperature, zones,
workouts — adds the numbers worked out from them to `_health.days`, and keeps the curves in `_healthraw` for 14 days. A type Google
refuses is logged (`health detail … failed`) and the rest still come in. Heart rate is read as 5-minute means, not 2-second samples,
so a run stays small. Naps get their stages and restlessness too. Kept nights and naps from before these were read are filled in one by one. The file's header lists every field. A gym-type workout of 15 minutes or more also ticks today's
*Went to gym* (`GYM` in the file lists the kinds), once a day.

`get_night` gives Claude one night by the clock, from the evening before to the end of the day, beside your usual numbers.

Of the 23 kinds of data [Google lists for the Fitbit Air](https://developers.google.com/health/data-types/device-compatibility) the
bridge reads 18. Left out: floors, swim lengths, two more forms of VO2 max, and irregular-rhythm notifications (these need a permission
of their own, `irn.readonly`). Google keeps the sleep score to its own app.

The link carries a signed state that lasts an hour, and the way back only shows a button: nothing is saved
until it is pressed. The refresh token is kept encrypted (AES-GCM, keyed from the client secret) at
`users/{uid}/meta/health-auth`, apart from the log. A new client secret means connecting again. If Google
ends the connection, the app's Health tile says *Disconnected*: ask for a new link. To cut it off yourself,
remove kERNAL at myaccount.google.com/connections.

## Bank texts from the phone

The phone runs **SMS Forwarder** (from F-Droid). It sends each bank text to `POST /api/sms` with its
own key, `SMS_KEY` — a different key from the others, which opens that one address and nothing
else, and works while the bridge is read-only. `src/money-texts.js` reads the text:

| The text | What happens |
|---|---|
| Card purchase, online payment (HNB *SMS ALERT: PURCHASE / INTERNET*), any other debit | added to that day's spending |
| Credit card purchase (*HNB SMS Alert VC : \*\*1234 :SHOP (Apprx) LKR …*) | added to that day's spending, marked as on the credit card (`how: 'credit card'`), so the app leaves it out of *Left the bank* until the bill is paid. Ones that came in before 1 Jan 2027 are named, and a waiting one counted, by the 5-minute job |
| ATM withdrawal | added to that day's spending, with the ATM fee |
| Money in (*credited*) | waits: income, or not? Income dated from the 25th counts for the next month (the salary), keeping its date — `incomeMonth()`, the same rule as the app's |
| A debit whose reason looks like a transfer (MB:…, CEFT …) | waits: an expense, a credit-card payment, or my own money? |
| Credit-card bill payment (*Credit Card Pmt* debit) | added to that month's Credit card line; the card's *Thank you for your payment* text is kept, not counted again |
| SOLO wallet top-up, *reload*, *TRTR* (in or out) | my own money moving, never counted — the reload itself (*SOLO Bill Pmt./DIALOG*) counts as spending |
| Something with an amount it can't place | waits: what was it? |
| A card payment in another currency (USD …) | added to spending at today's rate from open.er-api.com (only the currency code is sent); if no rate can be had it waits, and the every-minute job tries again — or answer with `"lkr"` |
| A refund (*TRANSACTION REVERSAL*) | the payment it undoes (same amount and place, ≤ 30 days before — Uber refunds can come days late) stops counting; its *ECOM REV* credit is kept, not counted. One with no payment found waits: take it off spending, income, or not counted |
| Any other same amount out and back in within a day | both marked as my own money moving |
| A declined payment, a foreign-currency account (AUD …) | kept, never counted |
| Balance alerts | kept, never counted |
| HNB promotions (*StopAd? … HNBPROMO*) | kept, never counted, never asked about |
| One-time codes | dropped, never stored |

Past texts can be brought in from a phone export (SMS Import / Export → `messages.ndjson`) by posting
them to `/api/sms` oldest first, the same way the forwarder does — done on 4 Dec 2026 for 23 Nov onward.

Every text is kept under `_sms` with card and account numbers cut to their last 4 digits; the same
text twice (a retry) is kept once. A waiting text is answered in the app (🏦 → Texts) or through Claude
with `POST /api/money-text {id|match, as: daily|income|card|none}` — an expense, income, a credit-card
payment (mine, or one I paid for someone), or not counted; there is no big-purchase answer; answering a counted one again moves it, taking the old amount back first. Bank-text changes
stay out of `/api/undo` — they're corrected by answering again.

**Spending categories.** The app's eight (Food, Transport, Groceries, Bills & reloads, Subscriptions,
Shopping, Gifts, Other) and its rules for reading one from the shop's name are copied in
`money-texts.js` (`SPEND_CATS`, `CAT_RULES`) — change both together. Claude tags an expense — a
bank text counted as one, or a card statement line — with `POST /api/spending-tag {id|match, date?,
category, note?}` (a category's name, id or a plain word for it: "clothes" is Shopping; "none" takes the
tag off). ATM cash is split instead, as in the app: `POST /api/cash-split {id|match?, parts:[{amount?,
category, note?}], remove?}` adds parts to the withdrawal's `split`; a part with no amount, or more
than is left, takes all that's left; the fee counts under Other by itself; with no `id`/`match` it
picks the one withdrawal with cash left, and asks back when there are more. `remove` takes a part
off (its number, words from it, or `all`). Tagging an ATM withdrawal puts all that's left under the
one category. `GET /api/money-texts?status=to_tag` lists what still needs a category. Texts read back
with `category` (and who gave it: you, the shop name, or an instalment's plan) or, for ATM cash,
`cash` with its parts and `left_to_split`. None of it changes day spending, and like answers it
stays out of `/api/undo`.

**Setup**

1. `npx wrangler secret put SMS_KEY` (a long random string, different from `API_SECRET_KEY`), then
   `npx wrangler deploy`.
2. In SMS Forwarder, tap **+** and make one rule per bank sender (the sender's name exactly as
   Messages shows it, e.g. `HNB`):
   - URL: `https://<your worker>.workers.dev/api/sms`
   - Headers: `{"Authorization": "Bearer <SMS_KEY>"}`
   - Message template: leave the default (`from`, `text`, `sentStamp`, `receivedStamp`, `sim`). A
     form post or plain text works too.
3. In Android settings, turn battery optimisation off for SMS Forwarder.
4. Check: the next bank text shows up in 🏦 → Texts within a few seconds. `npx wrangler tail`
   shows each call.

If the phone is lost, `npx wrangler secret put SMS_KEY` with a new value cuts it off at once.

## Safety

- Only someone with a key gets in: the connector's secret address, the REST key, the phone's
  SMS key (which opens `/api/sms` and nothing else), or the desktop card's key (`/api/desk` and nothing
  else: today's tasks, gym and water, never another day, money or notes). The Firebase key never leaves Cloudflare.
- Every write is conditional on the document's last update time, so it can't overwrite a change
  the app made a moment earlier — it re-reads and retries.
- Every change is logged to `users/{uid}/instinct` with the value before it.
  `POST /api/undo` puts the last one back (and refuses if the app has changed it since).
- The app's rules hold: no logging days that haven't happened, no clearing a whole day, a journal
  entry must fit on its page (700 characters).
- The service account gets **Cloud Datastore User** only — Firestore, nothing else in the project.

## Setup

1. **Service account.** Google Cloud console → project `monthly-plan-b7b30` → IAM & Admin →
   Service accounts → *Create*: name `instinct-bridge`, role **Cloud Datastore User** → Done.
   Open it → Keys → Add key → JSON. Keep that file out of git.
2. **Cloudflare.** A free account, then from this folder: `npx wrangler login`.
3. **Settings.** In `wrangler.toml` set `USER_UID` (Firebase console → Authentication → Users → User UID)
   and keep `COLLECTION = "demo"` for a first test. Then:
   ```
   npx wrangler secret put MCP_SECRET              # a long random string: the connector's key
   npx wrangler secret put API_SECRET_KEY          # another one: the REST API's key
   npx wrangler secret put FIREBASE_CLIENT_EMAIL   # client_email from the JSON
   npx wrangler secret put FIREBASE_PRIVATE_KEY    # private_key from the JSON
   npx wrangler deploy
   ```
4. **Claude.** Add `https://<worker>.workers.dev/mcp/<MCP_SECRET>` as a custom connector (see
   above) and ask for today's summary.
5. **Go live.** Once the demo test looks right, set `COLLECTION = "db"` and `npx wrangler deploy`.

## Endpoints

All take and return JSON; every request needs `Authorization: Bearer <API_SECRET_KEY>`.
`GET /api/help` lists them too.

| | |
|---|---|
| `GET /api/health` | ping: which collection, today's date, how many tasks |
| `GET /api/summary` | today's sheet, last-7-day average, open deadlines, counts |
| `GET /api/day?date=` | one day: score, done / not done, water, sleep, money, journal |
| `GET /api/days?from=&to=` | score per day (up to two months) |
| `GET /api/tasks` | the task names to use |
| `POST /api/day` | `{date?, done[], undone[], gym?, water_add_ml?, water_ml?, sleep_hours?, weight_kg?, spent_add?, spent?, big_purchase?:{amount, note}, remove_big_purchase?:{match?, amount?}, journal_append?, journal?}` |
| `GET/POST/PATCH/DELETE /api/note(s)` | `{text, color?}` · `{id\|match, text?\|append?}` |
| `GET/POST/PATCH/DELETE /api/deadline(s)` | `{title, due, note?}` · `{id\|match, status?: done\|cancelled\|open, …}` · DELETE `{id\|match}` (a linked map keeps its boxes) |
| `GET/POST/PATCH/DELETE /api/mindmap(s)` | `{title, branches, deadline?}` · `{id\|match, add?:{under?, items}, tick?, untick?, rename?, remove?}` |
| `GET /api/money-texts?status=` · `POST /api/money-text` | bank texts (pending, logged, skipped, all, to_tag) · `{id\|match, as: daily\|income\|card\|none}` |
| `POST /api/spending-tag` · `POST /api/cash-split` | an expense's category `{id\|match, date?, category, note?}` · ATM cash `{id\|match?, parts:[{amount?, category, note?}], remove?}` |
| `POST /api/savings` | the savings account with no maturity date: `{add \| balance, date?, match?}` — interest up to that day is added first |
| `POST /api/sms` | the phone's bank texts — `SMS_KEY` only (see above) |
| `GET/POST /api/desk` | the desktop card — `DESK_KEY` only, open while the REST API is read-only: today's tasks, gym, water and score · `{date, done?:[ids], undone?:[ids], gym?, water_add_ml?}` for today |
| `GET /api/log` · `POST /api/undo` | recent changes · take the last one back (not bank texts) |

Dates take `today`, `yesterday`, a weekday, `20 Oct` or `YYYY-MM-DD`; "today" is Sri Lanka time
(`TZ_OFFSET_MINUTES`). Tasks are matched loosely by their words; when a phrase could be two
tasks the reply asks back with `did_you_mean`. Scores are worked out exactly as the app does.
