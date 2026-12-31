/* ============================================================
   MONEY TEXTS — bank SMS from the phone, turned into the log's money

   The phone's SMS Forwarder app sends each bank text to POST /api/sms, with
   its own key (SMS_KEY), apart from Instinct's. The text is read here:

     credit / debit-card purchase, online payment, ATM withdrawal (+ its fee),
     any other debit                 → added to that day's spending at once
     money coming in                 → pending: income, or not?
     a debit that looks like a transfer → pending: spending, or a move
                                        between my own accounts?
     a text with an amount it can't read → pending: what was it?
     card bill payment, balance alerts,
     bank promotions                 → kept for the record, no money
     one-time codes                  → dropped, never stored

   Every text is kept under the reserved key `_sms` (newest first), with long
   numbers cut to their last 4 digits. A pending one is answered — in the app's
   🏦 drawer, or by Instinct through POST /api/money-text — as daily spending,
   a big purchase, income or nothing; a logged one can be changed the same way
   (its old effect is taken back first). Card swipes count as spending as they
   happen, so the card bill's payment is never counted again.
   ============================================================ */
export const SMS_KEY = '_sms';
// texts kept besides the pending ones: the ones that count as money (about seven months), and the rest (offers,
// declined payments, own money moving). They live in one Firestore document that is read whole and synced to
// every device, so the list also stays under KEEP_BYTES — well below Firestore's 1 MiB.
const KEEP = 600, KEEP_REST = 200, KEEP_BYTES = 400e3;
// what a text can be counted as: spending, income, the credit-card bill, or nothing ('big' is only
// read back from texts answered before 4 Dec 2026 — it is no longer offered)
const AS = ['daily', 'income', 'card', 'none'];

/* ---- reading one text ---- */
const amountOf = s => s == null ? null : Math.round(Number(String(s).replace(/,/g, '')) * 100) / 100;
const pad = n => String(n).padStart(2, '0');
/** dd.mm.yy | dd/mm/yy | dd-mm-yy (or yyyy) → 'YYYY-MM-DD', or null */
function textDate(t){
  const m = t.match(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})\b/);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]), mo = Number(m[2]), d = Number(m[1]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}
const MON = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const field = (t, re) => { const m = t.match(re); return m ? m[1].replace(/[-\s]+$/g, '').replace(/\s{2,}/g, ' ').trim() : null; };
const tidyPlace = p => p ? p.replace(/,\s*(LK|LKA)\b.*$/i, '').replace(/-{2,}.*$/, '').trim() || null : null;

/** Long digit runs (card and account numbers) cut down to their last 4. */
export const maskNumbers = t => String(t).replace(/\d[\d ]{6,}\d/g, run => {
  const digits = run.replace(/ /g, '');
  return digits.length >= 8 ? '••' + digits.slice(-4) : run;
});

const isOneTimeCode = t => /\b(OTP|one[- ]time (pass(word|code)?|code)|verification code|passcode)\b[^.]{0,40}?\b\d{4,8}\b/i.test(t)
  || /\b\d{4,8}\b[^.]{0,30}\b(is your|as your)\b[^.]{0,30}\b(OTP|code|password)/i.test(t);

/** Money moving between my own HNB account and SOLO (wallet top-ups, reloads, TRTR): not spending, not income.
    What the reload buys is its own text (SOLO Bill Pmt./DIALOG …), counted as spending. */
const OWN = /SOLO\s*Wallet|wallet\s*top-?up|^\s*re(load)?\s*$|\bTRTR\b/i;
// money put into a fixed deposit (the wording is a guess until a real one comes in)
const DEPOSIT = /\b(fixed|term|time)\s*dep(osit)?s?\b|\bF\.?D\.?(?=\s|$|\/|-|:)/i;

/** HNB — bought on the credit card: "HNB SMS Alert VC : **1234 :SHOP NAME COLOMBO (Apprx) LKR 2,860.00
    (10-Dec-2026 06:53:07 PM) Av.Bal : …" (that balance is the credit left, not money). Words of money coming
    back aren't taken for a purchase: no such text has been seen yet, so one waits and asks. */
const CREDIT = /SMS\s*Alert\s+[A-Z]{2}\s*:\s*\**\s*\d{4}\s*:\s*(.+?)\s*\(Appr?o?x?\.?\)\s*([A-Z]{3})\s*([\d,]+(?:\.\d+)?)(?:\s*\((\d{1,2})-([A-Z]{3})-(\d{4}))?/i;
export function creditBuy(text){
  const m = String(text || '').match(CREDIT);
  if (!m || /\b(revers|refund|cancel|credited|payment received)/i.test(text)) return null;
  const mo = m[5] ? MON.indexOf(m[5].toLowerCase()) + 1 : 0, currency = m[2].toUpperCase(), amount = amountOf(m[3]);
  if (!amount) return null;
  return { kind: currency === 'LKR' ? 'spend' : 'foreign', amount, ...(currency === 'LKR' ? {} : { currency }), how: 'credit card',
           place: m[1].replace(/\s+/g, ' ').trim().slice(0, 60), date: mo ? `${m[6]}-${pad(mo)}-${pad(Number(m[4]))}` : null };
}
/** Bought on the credit card: it is spending on its day, but only the bill's payment leaves the bank. Same as onCredit() in index.html. */
export const onCredit = x => x.how === 'credit card';

/** What a bank text says. kind: spend | atm | credit | transfer | unknown | skip (with why) | code */
export function readText(raw){
  const t = String(raw || '').replace(/\r/g, '').trim();
  if (!t) return { kind: 'skip', why: 'empty' };

  // HNB — an advert ("Enjoy 20% off … bills above LKR 5,000 … StopAd? SMS NO HNBPROMO"): the amount is the
  // offer's, nothing moved. Only HNB's own ad markers count, so a real alert can never be taken for one.
  if (/HNBPROMO|\bStopAd\b|hnb\.lk\/card-promotion/i.test(t)) return { kind: 'skip', why: 'bank promotion', date: textDate(t) };

  // HNB — balance above / below the limit you set: nothing moved
  if (/preferred (upper|lower) limit/i.test(t)) return { kind: 'skip', why: 'balance alert', date: textDate(t) };
  // a payment the bank refused: nothing moved
  if (/\bdeclined\b/i.test(t)) return { kind: 'skip', why: 'declined payment', date: textDate(field(t, /Date\s*:\s*([\d./-]+)/i) || t) };
  // a foreign-currency account ("AUD 679.00 credited …"): counted when it reaches the LKR account
  const fx = t.match(/^\s*([A-Z]{3})\s*[\d,]+(?:\.\d+)?\s*(?:credited|debited)/);
  if (fx && fx[1] !== 'LKR') return { kind: 'skip', why: `${fx[1]} account`, date: textDate(t) };

  // HNB — a card or online payment given back ("TRANSACTION REVERSAL, Credit account:…, Location:UBER, LK, Amount:…")
  if (/TRANSACTION\s+REVERSAL/i.test(t)){
    const amount = amountOf(field(t, /Amount[^:]*:\s*([\d,]+(?:\.\d+)?)/i));
    if (amount) return { kind: 'reversal', amount, place: tidyPlace(field(t, /Location\s*:\s*([^,]+(?:,\s*[A-Z]{2,3})?)/i)),
                         date: textDate(field(t, /Date\s*:\s*([\d./-]+)/i) || t) };
  }

  const cc = creditBuy(t); if (cc) return cc;

  // HNB — card bill paid (from the account, and the card's own thank-you): the swipes were counted already
  if (/thank you for your payment/i.test(t) && /card/i.test(t))
    return { kind: 'skip', why: 'card bill payment (counted from its debit text)', amount: amountOf(field(t, /LKR\s*([\d,]+(?:\.\d+)?)/i)), date: textDate(t) };

  // HNB — ATM e-receipt
  if (/ATM\s+Withdrawal/i.test(t)){
    const amount = amountOf(field(t, /Amt[^:]*:\s*([\d,]+(?:\.\d+)?)/i));
    const fee = amountOf(field(t, /(?:Txn\s*)?Fee\s*:\s*([\d,]+(?:\.\d+)?)/i)) || 0;
    if (amount) return { kind: 'atm', amount, fee, place: tidyPlace(field(t, /Location\s*:\s*([^\n]+)/i)), date: textDate(field(t, /Date\s*:\s*([\d./-]+)/i) || t) };
  }

  // HNB — "SMS ALERT: PURCHASE / INTERNET / …, Debit account:…, Location:…, Amount(Approx.):…"
  const alert = t.match(/SMS\s*ALERT\s*:\s*([A-Z][A-Z /&-]*?)\s*,/i);
  if (alert){
    const type = alert[1].trim().toUpperCase();
    const amount = amountOf(field(t, /Amount[^:]*:\s*([\d,]+(?:\.\d+)?)/i));
    const place = tidyPlace(field(t, /Location\s*:\s*([^,]+(?:,\s*[A-Z]{2,3})?)/i));
    const date = textDate(field(t, /Date\s*:\s*([\d./-]+)/i) || t);
    const into = /credit\s*(account|a\/c)/i.test(t) || /REVERSAL|REFUND|CREDIT|DEPOSIT/.test(type);
    // paid in another currency: the LKR amount isn't in the text, so it waits for one
    const currency = field(t, /Amount[^:]*:\s*[\d,]+(?:\.\d+)?\s*([A-Z]{3})\b/) || 'LKR';
    if (amount && currency !== 'LKR' && !into) return { kind: 'foreign', amount, currency, place, date, how: type.toLowerCase() };
    if (amount && !into && DEPOSIT.test(place || '')) return { kind: 'transfer', amount, place, date };
    if (amount) return { kind: into ? 'credit' : 'spend', amount, place, date, how: type.toLowerCase() };
  }

  // HNB — "LKR 1,234.00 debited to Ac No:… on dd/mm/yy … Reason:…"
  const debit = t.match(/LKR\s*([\d,]+(?:\.\d+)?)\s*debited/i);
  if (debit){
    const reason = field(t, /Reason\s*:\s*(.+?)(?:\s+Bal\s*:|\s+Protect\b|$)/i) || '';
    const base = { amount: amountOf(debit[1]), date: textDate(t), place: reason ? maskNumbers(reason).slice(0, 60) : null };
    if (/credit\s*card\s*p(a?y)?mt|card\s*payment|crd\s*pmt/i.test(reason)) return { kind: 'cardpay', ...base };
    if (OWN.test(reason)) return { kind: 'own', ...base };
    // money sent rather than spent at a shop: to a person (MB:<note>), a wallet, a reload, own accounts
    if (/\b(trf|transfer|fund|ceft|slips|own\s*a\/?c|trtr|reload|wallet\s*top-?up)\b/i.test(reason) || /^MB\s*:/i.test(reason))
      return { kind: 'transfer', ...base };
    if (DEPOSIT.test(reason)) return { kind: 'transfer', ...base };     // put into a deposit: still mine, so it asks
    return { kind: 'spend', ...base };
  }
  // money in: "LKR … credited to Ac No …"
  const credit = t.match(/LKR\s*([\d,]+(?:\.\d+)?)\s*credited/i) || t.match(/credited[^.]*?LKR\s*([\d,]+(?:\.\d+)?)/i);
  // a card payment given back (ECOM REV …): its TRANSACTION REVERSAL text is what takes it off
  if (credit && /\b(ECOM\s*REV|REVERSAL)\b/i.test(t)) return { kind: 'skip', why: 'refund (its reversal text counts it)', amount: amountOf(credit[1]), date: textDate(t) };
  if (credit && OWN.test(field(t, /Reason\s*:\s*(.+?)(?:\s+Bal\s*:|$)/i) || '')) return { kind: 'own', amount: amountOf(credit[1]), date: textDate(t),
    place: maskNumbers(field(t, /Reason\s*:\s*(.+?)(?:\s+Bal\s*:|$)/i) || '').slice(0, 60) || null };
  if (credit) return { kind: 'credit', amount: amountOf(credit[1]), date: textDate(t), place: maskNumbers(field(t, /Reason\s*:\s*(.+?)(?:\s+Bal\s*:|$)/i) || '').slice(0, 60) || null };

  if (isOneTimeCode(t)) return { kind: 'code' };

  // anything else with an amount: keep it and ask
  const any = t.match(/(?:LKR|Rs\.?)\s*([\d,]+(?:\.\d+)?)/i) || t.match(/([\d,]+\.\d{2})\s*(?:LKR|Rs)/i);
  if (any) return { kind: 'unknown', amount: amountOf(any[1]), date: textDate(t) };
  return { kind: 'skip', why: 'no amount in it', date: textDate(t) };
}

/** What the forwarder sent → { from, text, at (ms) }. Takes its JSON, a form, or plain text —
    and JSON whose "text" wasn't escaped (a receipt's line breaks), by reading the field out. */
export function readForwarded(raw, contentType = ''){
  const s = String(raw || '');
  const pickText = o => o && (o.text ?? o.message ?? o.body ?? o.msg ?? o.content ?? o.sms);
  const pickFrom = o => o && (o.from ?? o.sender ?? o.phone ?? o.number ?? o.address ?? '');
  const pickAt = o => o && Number(o.receivedStamp ?? o.sentStamp ?? o.timestamp ?? o.time ?? 0) || 0;
  if (/form-urlencoded/i.test(contentType)){
    const p = Object.fromEntries(new URLSearchParams(s));
    return { from: String(pickFrom(p) || ''), text: String(pickText(p) || ''), at: pickAt(p) };
  }
  try {
    const o = JSON.parse(s);
    if (o && typeof o === 'object' && pickText(o) != null) return { from: String(pickFrom(o) || ''), text: String(pickText(o)), at: pickAt(o) };
  } catch {}
  const m = s.match(/"(?:text|message|body)"\s*:\s*"([\s\S]*?)"\s*(?:,\s*"(?:sentStamp|receivedStamp|sim|from|timestamp)"|\}\s*$)/);
  if (m) return { from: (s.match(/"from"\s*:\s*"([^"]*)"/) || [])[1] || '', text: m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"'), at: Number((s.match(/"receivedStamp"\s*:\s*(\d+)/) || [])[1]) || 0 };
  return { from: '', text: s, at: 0 };
}

/* ---- the record and its effect on the log ---- */
const KIND_WORDS = { spend: 'Spent', atm: 'ATM withdrawal', credit: 'Money in', transfer: 'Money out', unknown: 'Bank text',
                     skip: 'No money', foreign: 'Paid abroad', reversal: 'Refund', cardpay: 'Credit card bill', own: 'Own money' };
/** In LKR — except a foreign payment not answered yet, which is still in its own currency (x.currency). */
export const totalOf = x => Math.round(((x.amount || 0) + (x.fee || 0)) * 100) / 100;
export function textTitle(x){
  const how = x.how === 'internet' ? 'Online' : x.how === 'purchase' ? 'Card' : x.how === 'credit card' ? 'Credit card' : null;
  if (x.kind === 'skip') return x.why ? x.why[0].toUpperCase() + x.why.slice(1) : 'No money moved';
  if (x.kind === 'atm') return 'ATM withdrawal' + (x.place ? ' · ' + x.place : '');
  if (x.kind === 'reversal') return 'Refund' + (x.place ? ' · ' + x.place : '');
  return (how ? how + ' · ' : KIND_WORDS[x.kind] + (x.place ? ' · ' : '')) + (x.place || '') + (x.paid ? ` (${x.paid})` : '');
}
/** For Instinct: what to ask about a pending text, in words. */
export function question(x){
  const lkr = 'LKR ' + Number(totalOf(x)).toLocaleString('en-US');
  if (x.kind === 'foreign') return `${x.amount} ${x.currency} was paid${x.place ? ' at ' + x.place : ''} on ${x.date}. How much was it in LKR (see the bank app or statement), and was it daily spending or a big purchase? Answer with "lkr" and "as".`;
  if (x.kind === 'reversal') return `${lkr} was given back${x.place ? ' by ' + x.place : ''} on ${x.date}, but I couldn't find the payment it undoes (refunds can come days late). Take it off spending ("daily"), count it as income, or not at all?`;
  if (x.kind === 'credit') return `${lkr} came into the account on ${x.date}${x.place ? ` (${x.place})` : ''}. Is it income, or not counted (your own transfer, a refund, someone paying back)?`;
  if (x.kind === 'transfer') return `${lkr} left the account on ${x.date}${x.place ? ` (${x.place})` : ''}. Was it an expense, a credit-card payment, or not counted (a move to your own account)?`;
  return `A bank text on ${x.date} I couldn't read for sure (${lkr}): "${x.text.slice(0, 140)}". Was it an expense, income, a credit-card payment, or not counted?`;
}
export function textView(x, cardLines){
  if (!Array.isArray(cardLines)) cardLines = [];                  // also used as list.map(textView)
  return { id: x.id, date: x.date, what: textTitle(x), amount: x.amount ?? null, ...(x.currency ? { currency: x.currency } : {}),
           ...(x.paid ? { paid_abroad: x.paid } : {}), ...(x.reversed ? { refunded_on: x.reversed } : {}),
           ...(x.fee ? { fee: x.fee } : {}), total: totalOf(x),
           kind: x.kind, status: x.status, ...(x.as ? { counted_as: x.as } : {}),
           ...(spends(x) ? catView(x, cardLines) : {}),
           ...(x.status === 'pending' ? { question: question(x) } : {}), text: x.text };
}

/* ---- spending categories: the app's (index.html SPEND_CATS / CAT_RULES / smsCat) — change both together ----
   An expense text or a card statement line has one category: the one I gave it (x.cat), else one read
   from the shop's name when it's plain, else an instalment's plan's. ATM cash is split instead
   (x.split = [{amt, cat, note?}]): the fee is Other, and what isn't split yet waits as "cash not yet split". */
export const SPEND_CATS = [
  { id: 'food', label: 'Food' }, { id: 'transport', label: 'Transport' }, { id: 'groceries', label: 'Groceries' },
  { id: 'bills', label: 'Bills & reloads' }, { id: 'subs', label: 'Subscriptions' }, { id: 'shopping', label: 'Shopping' },
  { id: 'gifts', label: 'Gifts' }, { id: 'other', label: 'Other' },
];
export const CAT_LABEL = Object.fromEntries(SPEND_CATS.map(c => [c.id, c.label]));
const CAT_RULES = [
  ['other',     /\bfee\b|\bfees\b|interest charge|late payment|stamp duty|\bcess\b/i],
  ['food',      /\buber\s*eats\b|pickme\s*food|restaurant/i],
  ['transport', /\buber\b|pickme|kangaroo cabs|\btaxi\b|ceypetco|lanka ioc|filling station|fuel|petrol|parking|expressway|railway/i],
  ['subs',      /netflix|spotify|youtube|google|apple\.com|icloud|cloudflare|openai|chatgpt|anthropic|claude\.ai|microsoft|github|adobe|canva|notion/i],
  ['bills',     /dialog|mobitel|hutch|airtel|\bslt\b|\bceb\b|electricity|water board|nwsdb|solo bill pmt|bill pmt/i],
  ['groceries', /keells|cargills|food\s*city|arpico|glomark|\bspar\b|laughs|supermarket|sathosa/i],
  ['gifts',     /flower|florist|bouquet|\bgift/i],
  ['shopping',  /daraz|amazon|aliexpress|temu|\bodel\b|cool planet|fashion|clothing|no\s*limit|abans|singer|softlogic/i],
  ['food',      /restaurant|\bcaf[eé]\b|coffee|bakery|bakers|bake\s*(mart|house|shop)|biri?yani|\bp\s*&\s*s\b|milk\s*bar|kfc|pizza|burger|mcdonald|subway|kottu|food\s*court|bistro|juice|tea\s*shop|pastry|\bcake|domino|perera & sons|barista|\bjava\b|eatery|hotel/i],
];
export const autoCat = x => { const t = String(x.place || ''); for (const [c, re] of CAT_RULES) if (re.test(t)) return c; return null; };
const planOf = x => (String(x.note || '').match(/^Instalment \d+\/\d+ · (.+)$/) || [])[1];
/** An instalment takes the tag of the same plan's latest tagged line. */
export function planCat(x, cardLines){
  const p = planOf(x); if (!p) return null;
  const y = cardLines.filter(l => l.cat && l.id !== x.id && planOf(l) === p).sort((a, b) => a.date < b.date ? 1 : -1)[0];
  return y ? y.cat : null;
}
export const catOf = (x, cardLines = []) => x.cat || autoCat(x) || planCat(x, cardLines);
/** Counted as an expense (what the Spending tab adds up). */
export const spends = x => x.status === 'logged' && x.as === 'daily' && !x.reversed;
export const isCash = x => x.kind === 'atm';
export const isSplit = x => isCash(x) && Array.isArray(x.split) && x.split.length > 0;
export const cashLeft = x => Math.round(((x.amount || 0) - (x.split || []).reduce((s, q) => s + (q.amt || 0), 0)) * 100) / 100;
/** Still needs a category: an expense with none, ATM cash with some not split, a card line with none. */
export const needsTag = (x, cardLines = []) => x.status ? spends(x) && (isCash(x) ? !isSplit(x) || cashLeft(x) > 0 : !catOf(x, cardLines)) : !catOf(x, cardLines);

const CAT_WORDS = { food: /^(food|eat|eating|meal|meals|lunch|dinner|breakfast|snack|snacks|restaurant|takeaway)$/, transport: /^(transport|travel|taxi|cab|bus|train|tuk|tuk-tuk|tuktuk|uber|pickme|fuel|petrol)$/,
  groceries: /^(grocery|groceries|vegetables|veg|market|supermarket)$/, bills: /^(bill|bills|bills & reloads|bills and reloads|reload|reloads|utilities|phone)$/,
  subs: /^(sub|subs|subscription|subscriptions)$/, shopping: /^(shop|shopping|clothes)$/, gifts: /^(gift|gifts|present|presents)$/, other: /^(other|others|misc)$/ };
/** A category from words: its id, its label or a plain synonym; '' / none / auto clears it. Throws with the options. */
export function readCat(s){
  const t = String(s ?? '').toLowerCase().trim();
  if (['', 'none', 'auto', 'clear', 'untag'].includes(t)) return null;
  const hit = SPEND_CATS.find(c => c.id === t || c.label.toLowerCase() === t) || SPEND_CATS.find(c => CAT_WORDS[c.id].test(t));
  if (!hit) { const e = new Error(`"${s}" isn't a spending category. Use one of: ${SPEND_CATS.map(c => c.label).join(', ')}.`); e.options = SPEND_CATS.map(c => c.id); throw e; }
  return hit.id;
}
/** What an expense text or card line counts under, for reading back. */
export function catView(x, cardLines = []){
  if (isCash(x)){
    const left = cashLeft(x);
    return { cash: { parts: (x.split || []).map(q => ({ amount: q.amt, category: CAT_LABEL[q.cat] || q.cat, ...(q.note ? { note: q.note } : {}) })),
      ...(x.fee ? { fee: x.fee, fee_category: 'Other' } : {}), left_to_split: left } };
  }
  const c = catOf(x, cardLines);
  return { category: c ? CAT_LABEL[c] : null, ...(c ? { category_by: x.cat ? 'you' : planCat(x, cardLines) && !autoCat(x) ? 'plan' : 'shop name' } : {}),
           ...(x.note ? { note: x.note } : {}) };
}
/** ATM cash: a new part — amt (none, or more than is left: all the rest) went on cat. The parts replace any one tag. */
export function splitAdd(x, amt, cat, note){
  const left = cashLeft(x), a = amt > 0 ? Math.min(Math.round(amt * 100) / 100, left) : left;
  if (!(a > 0)) return null;
  const y = { ...x, split: [...(Array.isArray(x.split) ? x.split : []), { amt: a, cat, ...(note ? { note: String(note).slice(0, 40) } : {}) }] };
  delete y.cat;
  return { x: y, amt: a };
}

/** Money in from the 25th on (the salary) is for the next month: a date in the month an income dated `k`
    counts in. Same rule as incomeMonth() in index.html. */
export const INCOME_NEXT_FROM = 25;
export function incomeMonth(k){
  const y = Number(k.slice(0, 4)), m = Number(k.slice(5, 7));
  if (Number(k.slice(8)) < INCOME_NEXT_FROM) return k;
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

/* ---- counting, by text: the app's dayCount() and paidCount() (index.html) — change both together ----
   A day's `tx` is { text id: LKR } (a refund is negative), part of e.money; what was typed is the rest. A
   month's `paid` is the same for card payments, beside the bill typed in `card`. Setting a text's amount
   by its id can be repeated without counting it twice. Texts counted this way carry led:1; older ones
   (before 27 Dec 2026) are inside money / card with no entry of their own. */
const txAmt = x => Math.round(totalOf(x)) * (x.kind === 'reversal' ? -1 : 1);
const without = (o, id) => { const y = { ...(o || {}) }; delete y[id]; return Object.keys(y).length ? y : undefined; };
const put = (o, k, v) => { if (v === undefined) delete o[k]; else o[k] = v; return o; };
const newDay = () => ({ checks: {}, water: 0, sleep: null, money: 0, big: [], gym: false });
export function dayCount(e, x, on){
  const had = e.tx && x.id in e.tx, was = had ? e.tx[x.id] : 0;
  if (on){ const a = txAmt(x); e.tx = { ...(e.tx || {}), [x.id]: a }; e.money = Math.round((e.money || 0) + a - was); }
  else if (had){ put(e, 'tx', without(e.tx, x.id)); e.money = Math.round((e.money || 0) - was); }
  else if (!x.led) e.money = Math.max(0, Math.round((e.money || 0) - txAmt(x)));
  return e;
}
export function paidCount(m, x, on){
  if (on) m.paid = { ...(m.paid || {}), [x.id]: Math.round(totalOf(x)) };
  else if (m.paid && x.id in m.paid) put(m, 'paid', without(m.paid, x.id));
  else if (!x.led) m.card = Math.max(0, Math.round((m.card || 0) - totalOf(x)));
  return m;
}
/** Before a counted text is dropped for good: its day keeps the amount and the category (tc), a month its card payment.
    Same shape as effects(); repeating it changes nothing. */
export function keepDropped(x, monthOf, cardLines = []){
  if (spends(x)) return [{ key: x.date, what: 'money text kept with its day', fn: e => {
    if (!e || (x.led && !(e.tx && x.id in e.tx))) return e;
    let c = catOf(x, cardLines);
    if (isSplit(x)){ c = {}; for (const q of x.split) c[q.cat] = (c[q.cat] || 0) + q.amt; if (x.fee) c.other = (c.other || 0) + x.fee; if (cashLeft(x) > 0) c.cash = cashLeft(x); }
    e = { ...e, tx: { [x.id]: txAmt(x), ...(e.tx || {}) } };
    if (c) e.tc = { ...(e.tc || {}), [x.id]: c };
    if (onCredit(x)) e.cr = { ...(e.cr || {}), [x.id]: 1 };          // still known as bought on the credit card
    return e; } }];
  if (x.status === 'logged' && x.as === 'card' && !x.led) return [{ key: '_finance', what: 'card payment kept', fn: f => {
    const id = monthOf(x.date), m = f && f[id]; if (!m || (m.paid && x.id in m.paid)) return f;
    const amt = Math.round(totalOf(x));
    return { ...f, [id]: { ...m, card: Math.max(0, (m.card || 0) - amt), paid: { ...(m.paid || {}), [x.id]: amt } } }; } }];
  return [];
}

/** The changes to make for `x` counted as `as`, or taken back (`sign` −1). Returns [{key, fn, what}]. */
export function effects(x, as, sign, monthOf){
  const amt = totalOf(x), k = x.date, note = (textTitle(x) || 'Bank').slice(0, 40);
  if (as === 'daily') return [{ key: k, what: `money text ${sign > 0 ? '+' : '−'}${amt} spending ${k}`, fn: e => dayCount(e || newDay(), x, sign > 0) }];
  if (as === 'big') return [{ key: k, what: `money text ${sign > 0 ? '+' : '−'}big purchase ${k}`, fn: e => {
    e = e || newDay();
    e.big = [...(e.big || [])];
    if (sign > 0) e.big.some(b => b.sms === x.id) || e.big.push({ amt: Math.round(amt), note, sms: x.id });
    else { const i = e.big.findIndex(b => b.sms === x.id); if (i >= 0) e.big.splice(i, 1); }
    return e; } }];
  if (as === 'card') return [{ key: '_finance', what: `money text ${sign > 0 ? '+' : '−'}card ${k}`, fn: f => {
    f = f || {}; const id = monthOf(k);
    f[id] = paidCount({ income: [], card: 0, ...(f[id] || {}) }, x, sign > 0);
    return f; } }];
  if (as === 'income') return [{ key: '_finance', what: `money text ${sign > 0 ? '+' : '−'}income ${k}`, fn: f => {
    f = f || {}; const id = monthOf(incomeMonth(k)); const m = f[id] = { income: [], card: 0, ...(f[id] || {}) };
    m.income = [...(m.income || [])];
    if (sign > 0) Object.values(f).some(mf => mf && (mf.income || []).some(i => i.sms === x.id)) || m.income.push({ date: k, amt: Math.round(amt), note: (x.place || 'From a bank text').slice(0, 40), sms: x.id });
    else Object.values(f).forEach(mf => { if (mf && Array.isArray(mf.income)) mf.income = mf.income.filter(i => i.sms !== x.id); });   // wherever it was moved
    return f; } }];
  return [];
}

/** The counted payment a refund undoes: same amount and place, up to 30 days before it, newest first. */
export function reversedBy(list, rev){
  const near = k => { const d = (Date.parse(rev.date) - Date.parse(k)) / 864e5; return d >= 0 && d <= 30; };
  const place = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const rp = place(rev.place);
  return list.find(x => (x.kind === 'spend' || x.kind === 'foreign') && x.status === 'logged' && (x.as === 'daily' || x.as === 'big')
    && !x.reversed && Math.abs((x.amount || 0) - rev.amount) < 0.005 && near(x.date)
    && (!rp || !place(x.place) || place(x.place).includes(rp) || rp.includes(place(x.place)))) || null;
}

/** Money out and the same money in within a day (a wallet top-up and its reload): a move between
    my own accounts, not spending or income. The waiting half of such a pair, or null. */
export function otherHalf(list, x){
  const want = x.kind === 'credit' ? 'transfer' : x.kind === 'transfer' ? 'credit' : null;
  if (!want) return null;
  const days = k => Math.abs(Date.parse(x.date) - Date.parse(k)) / 864e5;
  return list.find(y => y.kind === want && y.status === 'pending' && Math.abs((y.amount || 0) - (x.amount || 0)) < 0.005 && days(y.date) <= 1) || null;
}

/** Newest first; every pending one stays. The ones that count as money go last: dropping one loses its category. */
export function trimList(list){
  const size = x => new TextEncoder().encode(JSON.stringify(x)).length + 1;
  const counts = x => x.status === 'logged' && x.as !== 'none';
  let money = 0, rest = 0, bytes = 0;
  const keep = new Set(list.filter(x => x.status === 'pending'));
  keep.forEach(x => { bytes += size(x); });
  for (const x of list) if (counts(x) && money < KEEP && bytes + size(x) <= KEEP_BYTES){ keep.add(x); money++; bytes += size(x); }
  for (const x of list) if (!keep.has(x) && !counts(x) && rest < KEEP_REST && bytes + size(x) <= KEEP_BYTES){ keep.add(x); rest++; bytes += size(x); }
  return list.filter(x => keep.has(x));
}
export const ANSWERS = AS;
