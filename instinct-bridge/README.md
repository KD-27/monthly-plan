# Instinct bridge

Lets Instinct — the WhatsApp / iMessage assistant — read and update the
Monthly Plan log from a text or voice message: *"drank 500 ml, went to the gym"*, *"note: call
the bank"*, *"deadline thesis draft 20 Oct"*, *"make a mind map for the trip"*, *"how did I do
this week?"*.

```
You ─WhatsApp─▶ Instinct ─HTTPS + Bearer key─▶ this Worker ─service account─▶ Firestore ─live─▶ the app
```

Instinct can't sign in with Google, so it calls this Cloudflare Worker with a secret key. The
Worker holds a Google service-account key (as encrypted Worker secrets), signs its own
short-lived access token with Web Crypto, and reads and writes the same Firestore documents the
app syncs (`users/{uid}/db/{key}`, the value as JSON text in `j`). The app's listener picks the
change up within a second or two, on the phone and the laptop.

## Status (14 Oct 2026)

Deployed on the real log and **read-only** (`READ_ONLY = "1"`): Instinct answers questions about
the log, and every change is refused at the bridge. Instinct's own tool can only send GET requests
from this account (a request for write access is with its team). To allow changes later, set
`READ_ONLY = "0"` and deploy. The write endpoints below are built and tested, ready for that.

**Meanwhile, writes go through a Notion inbox (temporary).** Instinct can write to Notion, so it
adds one row per change to the "Monthly Plan inbox" database (Request · Action · Body JSON ·
Status · Result). A cron trigger runs every minute: it claims each new row (Status → Working, so
nothing is applied twice), runs it through the same actions as the API — same rules, change log,
undo — and writes Done or Failed with the reason for Instinct to read back. Secrets
`NOTION_TOKEN` and `NOTION_DATABASE_ID`; code in `src/notion-inbox.js`. To remove it: delete that
file, its import and `scheduled` in `index.js`, the `[triggers]` block in `wrangler.toml`, and the
two secrets. `POST /api/inbox/run` (with the key) runs it at once; `POST /api/write-test` answers
even while read-only and changes nothing — it shows whether a caller can send POST at all.

## Bank texts from the phone

The phone runs **SMS Forwarder** (from F-Droid). It sends each bank text to `POST /api/sms` with its
own key, `SMS_KEY` — a different key from Instinct's, which opens that one address and nothing
else, and works while the bridge is read-only. `src/money-texts.js` reads the text:

| The text | What happens |
|---|---|
| Card purchase, online payment (HNB *SMS ALERT: PURCHASE / INTERNET*), any other debit | added to that day's spending |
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
text twice (a retry) is kept once. A waiting text is answered in the app (🏦 → Texts) or by Instinct
with `POST /api/money-text {id|match, as: daily|income|card|none}` — an expense, income, a credit-card
payment (mine, or one I paid for someone), or not counted; there is no big-purchase answer (or the Notion inbox's "money text"
action); answering a counted one again moves it, taking the old amount back first. Bank-text changes
stay out of `/api/undo` — they're corrected by answering again.

**Spending categories.** The app's eight (Food, Transport, Groceries, Bills & reloads, Subscriptions,
Shopping, Gifts, Other) and its rules for reading one from the shop's name are copied in
`money-texts.js` (`SPEND_CATS`, `CAT_RULES`) — change both together. Instinct tags an expense — a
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
stays out of `/api/undo`. In the Notion inbox these are the Actions "spending tag" and "split cash";
the bridge adds any Action option the column lacks on its first run.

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

- Only someone with the key gets in; the Firebase key never leaves Cloudflare.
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
3. **Settings.** In `wrangler.toml` set `USER_UID` (Settings → Instinct AI → Account in the app)
   and keep `COLLECTION = "demo"` for a first test. Then:
   ```
   npx wrangler secret put API_SECRET_KEY          # a long random string
   npx wrangler secret put FIREBASE_CLIENT_EMAIL   # client_email from the JSON
   npx wrangler secret put FIREBASE_PRIVATE_KEY    # private_key from the JSON
   npx wrangler deploy
   ```
4. **The app.** Settings → Instinct AI: paste the Worker's address and the key → *Test
   connection* → *Copy prompt for Instinct* → paste it into the Instinct chat. The prompt never
   contains the key: give Instinct the key only through its own secure link, never in the chat.
5. **Go live.** Once the demo test looks right, set `COLLECTION = "db"` and `npx wrangler deploy`.

To cut Instinct off, put a new `API_SECRET_KEY` (and paste the new prompt into Instinct if you
want it back).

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
| `POST /api/sms` | the phone's bank texts — `SMS_KEY` only (see above) |
| `GET /api/log` · `POST /api/undo` | recent changes · take the last one back (not bank texts) |

Dates take `today`, `yesterday`, a weekday, `20 Oct` or `YYYY-MM-DD`; "today" is Sri Lanka time
(`TZ_OFFSET_MINUTES`). Tasks are matched loosely by their words; when a phrase could be two
tasks the reply asks back with `did_you_mean`. Scores are worked out exactly as the app does.
