/* ============================================================
   MCP — the log as tools for Claude (a remote MCP server)

   Claude adds this Worker as a custom connector, at
     https://<worker>/mcp/<MCP_SECRET>
   (the secret in the address is the key: a connector with no sign-in).
   Claude Code can also use https://<worker>/mcp with the header
   "Authorization: Bearer <MCP_SECRET>".

   Streamable HTTP, stateless: each POST carries one JSON-RPC message (or a
   batch) and gets its answer back as JSON. Every tool runs through the same
   actions as the REST API (index.js ROUTES), so the rules, the change log
   and undo are the same. The read-only switch guards only the REST door;
   the connector can change the log, since only its secret opens it.
   ============================================================ */

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const KINDS = ['friend', 'family', 'work', 'academic', 'other'];
const DATE = { type: 'string', description: '"today" (the default), "yesterday", a weekday, "20 Oct" or YYYY-MM-DD. Sri Lanka time.' };
const PICK = {
  id: { type: 'string', description: 'Its id, from a list.' },
  match: { type: 'string', description: 'A few words of it, when you have no id.' },
};
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num = description => ({ type: 'number', description });
const obj = (properties, required) => ({ type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false });
const READ = { readOnlyHint: true }, WRITE = { readOnlyHint: false, destructiveHint: false }, DEL = { readOnlyHint: false, destructiveHint: true };

/** name → [method, path, description, input schema, annotations] */
const TOOLS = {
  /* ---- the day ---- */
  get_summary: ['GET', '/api/summary', "Today's sheet (score, done and not done, water, sleep, money), the last-7-day average, open deadlines, and bank texts waiting for an answer. Start here.", obj({}), READ],
  get_day: ['GET', '/api/day', 'One day in full: score, each task done or not, water, sleep, weight, money, big purchases, journal.', obj({ date: DATE }), READ],
  get_days: ['GET', '/api/days', 'Score per day over a range (up to two months).', obj({ from: str('YYYY-MM-DD'), to: str('YYYY-MM-DD') }, ['from', 'to']), READ],
  list_tasks: ['GET', '/api/tasks', 'The task names and their points. Use these words when ticking tasks.', obj({}), READ],
  log_day: ['POST', '/api/day', 'Log anything for one day in ONE call — only what was mentioned. Tasks are matched loosely by their words; a phrase that could be two tasks comes back with did_you_mean. "gym" in done marks a gym day. water_add_ml / spent_add add to the day; water_ml / spent set the total. Days up to today only.',
    obj({
      date: DATE,
      done: { type: 'array', items: { type: 'string' }, description: 'Tasks done.' },
      undone: { type: 'array', items: { type: 'string' }, description: 'Tasks to untick.' },
      gym: { type: 'boolean' },
      water_add_ml: num('Water to add, in ml.'), water_ml: num("The day's total water, in ml."),
      sleep_hours: num('Hours slept.'), weight_kg: num('Weight in kg.'),
      spent_add: num('LKR to add to the day\'s spending.'), spent: num("The day's total spending in LKR."),
      big_purchase: obj({ amount: num('LKR'), note: str('What it was.') }, ['amount']),
      remove_big_purchase: obj({ match: str('Words from its note.'), amount: num('LKR') }),
      journal_append: str('Text added to the end of the journal page.'), journal: str('Replaces the journal page.'),
    }), WRITE],

  /* ---- notes ---- */
  list_notes: ['GET', '/api/notes', 'The sticky notes.', obj({}), READ],
  add_note: ['POST', '/api/note', 'Add a sticky note. Lines starting with "- " become a bullet list.', obj({ text: str('The note.'), color: str('sand (default), sage, sky, rose, lilac, butter') }, ['text']), WRITE],
  edit_note: ['PATCH', '/api/note', 'Change a note: append to it, or replace its text.', obj({ ...PICK, append: str('Added at the end.'), text: str('Replaces the text.'), color: str('A note colour.') }), WRITE],
  delete_note: ['DELETE', '/api/note', 'Delete a note.', obj(PICK), DEL],

  /* ---- wish list ---- */
  list_wishes: ['GET', '/api/wishes', 'My wish list: things I want to buy, numbered, each with its price, a link to buy it and a picture.', obj({}), READ],
  add_wish: ['POST', '/api/wish', 'Add a thing to my wish list. Give the page where I can buy it, and the direct address of a picture of it (it shows as a small picture that opens large), not of a page.',
    obj({ name: str('The product.'), price: num('Its price in LKR.'), link: str('The page where I can buy it.'), image: str('Direct address of a picture (https).'), number: num('Its place in the list (last if left out).') }, ['name']), WRITE],
  edit_wish: ['PATCH', '/api/wish', 'Change a wish: its name, price, link, picture or number. An empty link or image, or a price of 0, takes it off.',
    obj({ ...PICK, name: str(''), price: num('LKR'), link: str(''), image: str('Direct address of a picture (https).'), number: num('Its new place in the list.') }), WRITE],
  delete_wish: ['DELETE', '/api/wish', 'Take a thing off the wish list.', obj(PICK), DEL],

  /* ---- deadlines ---- */
  list_deadlines: ['GET', '/api/deadlines', 'Deadlines (open by default).', obj({ status: str('open | done | cancelled | all') }), READ],
  add_deadline: ['POST', '/api/deadline', 'Add a deadline.', obj({ title: str('What is due.'), due: str('YYYY-MM-DD, a weekday or "20 Oct".'), note: str('Optional.') }, ['title', 'due']), WRITE],
  edit_deadline: ['PATCH', '/api/deadline', 'Mark a deadline done, cancelled or open again, or change it.', obj({ ...PICK, status: str('done | cancelled | open'), title: str(''), due: str(''), note: str('') }), WRITE],
  delete_deadline: ['DELETE', '/api/deadline', 'Delete a deadline added by mistake (to finish one, set status done instead).', obj(PICK), DEL],

  /* ---- mind maps ---- */
  list_mind_maps: ['GET', '/api/mindmaps', 'The mind maps.', obj({}), READ],
  get_mind_map: ['GET', '/api/mindmap', 'One mind map as an outline.', obj(PICK), READ],
  create_mind_map: ['POST', '/api/mindmap', 'Make a mind map. branches: ["Writing", {"text":"Results","children":["Tables","Figures"]}] or an indented outline as one string.',
    obj({ title: str('The centre.'), branches: { description: 'Branches: a list of text or {text, children}, or an indented outline string.' }, deadline: str('Words from a deadline to link it to (optional).') }, ['title']), WRITE],
  edit_mind_map: ['PATCH', '/api/mindmap', 'Change a mind map: add boxes (under a box), tick or untick boxes, rename or remove one.',
    obj({ ...PICK, add: obj({ under: str('The box to add under (the centre if left out).'), items: { description: 'Text, a list, or an outline.' } }), tick: str('A box to mark done.'), untick: str('A box to mark not done.'), rename: obj({ box: str(''), to: str('') }), remove: str('A box to remove.') }), WRITE],
  delete_mind_map: ['DELETE', '/api/mindmap', 'Delete a mind map.', obj(PICK), DEL],

  /* ---- money (bank texts from the phone) ---- */
  list_money_texts: ['GET', '/api/money-texts', 'Bank texts the phone forwarded. pending = waiting for an answer; to_tag = expenses with no category yet (and ATM cash not split, card statement lines).', obj({ status: str('pending (default) | logged | skipped | all | to_tag') }), READ],
  answer_money_text: ['POST', '/api/money-text', 'Say what a bank text was: daily (an expense), income, card (a credit-card payment) or none (not counted — e.g. a move between my own accounts). Also changes one already counted. A payment still in another currency needs lkr (what it cost in LKR).',
    obj({ ...PICK, match: str('Words from the text, or its amount.'), as: str('daily | income | card | none'), lkr: num('For a payment in another currency: its cost in LKR.') }, ['as']), WRITE],
  tag_spending: ['POST', '/api/spending-tag', 'Give an expense (a bank text counted as spending, or a card statement line) its category. Tagging ATM cash puts all of it that is left under that one category.',
    obj({ ...PICK, match: str("Words from the shop's name, or the amount."), date: str('YYYY-MM-DD, when two look alike.'), category: str('Food, Transport, Groceries, Bills & reloads, Subscriptions, Shopping, Gifts, Other — or "none" to take it off.'), note: str('What it was (optional).') }, ['category']), WRITE],
  split_cash: ['POST', '/api/cash-split', 'Split an ATM withdrawal into what the cash went on. A part with no amount takes all that is left; the ATM fee goes under Other by itself. Leave out id/match when only one withdrawal has cash left. remove takes a part back (its number, words from it, or "all").',
    obj({ ...PICK, match: str('The withdrawal: its amount (e.g. "5030") or place.'), parts: { type: 'array', items: obj({ amount: num('LKR (leave out for all the rest).'), category: str('A spending category.'), note: str('What it was.') }, ['category']) }, remove: str('A part to take off: its number, words from it, or "all".') }), WRITE],

  update_savings: ['POST', '/api/savings', 'Put money into, or take it out of, my savings account (the money market one, not a fixed deposit): its balance with the interest up to that day, plus or minus the amount. Moving money there is not spending. Money never enters the score.',
    obj({ add: num('LKR put in; a minus for money taken out.'), balance: num('Or: the exact balance the bank shows.'), date: DATE, match: str("Words from the account's name, when there is more than one.") }), WRITE],

  /* ---- network ---- */
  list_people: ['GET', '/api/people', 'People in the network: name, what they do, kind, tags, when we last talked. Filter by words, a tag or a kind.', obj({ q: str('Words to look for (name, work, about, tags, contacts, conversations).'), tag: str('Only people with this tag.'), kind: str(KINDS.join(' | ')) }), READ],
  get_person: ['GET', '/api/person', 'One person in full: about, contact lines, and every conversation (newest first).', obj({ ...PICK, match: str('Their name, or part of it.') }), READ],
  add_person: ['POST', '/api/person', 'Add someone to the network.',
    obj({ name: str('Their name.'), role: str('What they do — job, studies, what they are building.'), kind: str(KINDS.join(' | ') + ' (default friend)'), tags: { type: 'array', items: { type: 'string' }, description: 'Tags, e.g. ["Royal College", "Engineering"].' }, about: str('How we know each other, background, how we can help each other.'), reach: { type: 'array', items: { type: 'string' }, description: 'Contact lines as typed: "+94 77 …", "name@mail.com", "LinkedIn: https://…".' } }, ['name']), WRITE],
  update_person: ['PATCH', '/api/person', 'Change someone: any field, or add/remove tags and contact lines, or add to their About.',
    obj({ ...PICK, match: str('Their name, or part of it.'), name: str(''), role: str(''), kind: str(KINDS.join(' | ')), tags: { type: 'array', items: { type: 'string' }, description: 'Replaces all tags.' }, add_tags: { type: 'array', items: { type: 'string' } }, remove_tags: { type: 'array', items: { type: 'string' } }, about: str('Replaces About.'), about_append: str('Added to the end of About.'), reach: { type: 'array', items: { type: 'string' }, description: 'Replaces the contact lines.' }, add_reach: { type: 'array', items: { type: 'string' } } }), WRITE],
  add_conversation: ['POST', '/api/person/talk', 'Record a conversation with someone: the date and what we talked about.', obj({ ...PICK, match: str('Their name, or part of it.'), date: DATE, text: str('What we talked about.') }, ['text']), WRITE],
  edit_conversation: ['PATCH', '/api/person/talk', "Correct a conversation: its text or date. talk is the conversation's id, or words from it.", obj({ ...PICK, match: str('Their name, or part of it.'), talk: str('The conversation: its id or words from it.'), text: str('Replaces the text.'), append: str('Added to the end.'), date: DATE }, ['talk']), WRITE],

  /* ---- German (Duolingo) ---- */
  get_german: ['GET', '/api/duolingo', 'German on Duolingo: streak, whether I practised today and how much XP, the last 14 days. Synced from my Duolingo profile every 5 minutes; the German task ticks itself when today\'s XP goes up.', obj({}), READ],

  /* ---- health (Fitbit, through Google Health) ---- */
  get_health: ['GET', '/api/google-health', 'Sleep (with stages and restless moments), resting heart rate, heart-rate variability, blood oxygen, breathing, steps, heart rate asleep and awake, skin temperature, active and sitting minutes and workouts from my Fitbit: today and the last 14 days. Synced every 5 minutes; the sleep fills in that day\'s sleep hours by itself, and a gym workout of 15 minutes or more ticks today\'s "Went to gym".', obj({}), READ],
  get_night: ['GET', '/api/google-health/night', 'One night in full, by the clock and without a break at midnight: each sleep stage, each restless moment, heart rate, HRV and oxygen through the night, heart rate and steps the evening before and the day after, naps that day, and my usual numbers from the nights before. Use it for any question about how I slept or what a night did to me. A night belongs to the day it ended on. Curves go back 14 days.', obj({ date: DATE }), READ],
  connect_health: ['POST', '/api/google-health/connect', 'Get the link that connects (or reconnects) Google Health. Give me the link to open; it lasts one hour.', obj({}), WRITE],

  /* ---- safety ---- */
  recent_changes: ['GET', '/api/log', 'What was changed through here recently.', obj({ limit: num('How many (up to 30).') }), READ],
  undo: ['POST', '/api/undo', 'Take back the last change made through here (refused if the app changed it since). Bank-text answers are corrected by answering again instead.', obj({}), DEL],
};

const INSTRUCTIONS = `This is kERNAL (it was called Monthly Plan), my personal hub: my daily discipline tracker, plus money, notes, a wish list, deadlines, mind maps and my network of people, German on Duolingo (a scored daily task that ticks itself), and sleep and health numbers from my Fitbit.
- Each day has tasks I tick. Done tasks add their points; tasks NOT done subtract them. That is the point of the app (a Solo Leveling-style "System"), so never soften it. A day's score locks at midnight, Sri Lanka time. Days can be logged up to today, never ahead.
- A day also has water (ml), sleep (hours), weight (kg), money spent (LKR), big purchases and a one-page journal. Money never enters the score.
- Sleep fills itself in from the Fitbit (get_health). Log sleep_hours only when I say a number myself: mine then stays for that day. Health numbers never enter the score, except sleep.
- From one message, catch every item and send them together in one log_day call. Never invent task names: use list_tasks, and offer did_you_mean when a phrase doesn't match.
- Bank texts: card purchases, online payments and ATM withdrawals count as that day's spending by themselves. Before logging money I mention with spent_add or big_purchase, check list_money_texts (status logged): if a bank text already counted it (same day, same amount), don't add it again. When get_summary shows texts waiting, ask me about them in one short line each.
- When "ok" is false, tell me the error plainly, or ask which one I meant from "options".
- After a change, answer in a line or two with what was saved and where the day stands. Money is in LKR. "undo", "that's wrong" or "you misheard" → undo.`;

/** The connector's door: POST /mcp/<secret> (or /mcp with the secret as a Bearer token). Returns a Response, or null if the path isn't ours. */
export async function handleMcp(request, env, url, handle, sameText){
  const m = url.pathname.match(/^\/mcp(?:\/([^/]+))?\/?$/);
  if (!m) return null;
  const given = m[1] || (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  // no secret set, or the wrong one: say nothing about what's here
  if (!env.MCP_SECRET || !given || !(await sameText(given, env.MCP_SECRET))) return new Response('Not found', { status: 404 });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST', ...CORS } });
  let msg;
  try { msg = await request.json(); } catch { return rpc(null, null, { code: -32700, message: 'Parse error' }); }
  const one = async x => {
    if (!x || x.jsonrpc !== '2.0' || typeof x.method !== 'string') return reply(x && x.id, null, { code: -32600, message: 'Invalid request' });
    if (x.id === undefined || x.id === null) return null;                 // a notification: nothing to say back
    try { return reply(x.id, await answer(x, env, handle)); }
    catch (err){ return reply(x.id, null, err.rpc || { code: -32603, message: String(err && err.message || err) }); }
  };
  const out = Array.isArray(msg) ? (await Promise.all(msg.map(one))).filter(Boolean) : await one(msg);
  if (!out || (Array.isArray(out) && !out.length)) return new Response(null, { status: 202, headers: CORS });
  return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', ...CORS } });
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
               'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version' };
const reply = (id, result, error) => ({ jsonrpc: '2.0', id: id ?? null, ...(error ? { error } : { result }) });
const rpc = (id, result, error) => new Response(JSON.stringify(reply(id, result, error)), { status: error ? 400 : 200, headers: { 'Content-Type': 'application/json', ...CORS } });
const fail = (code, message) => Object.assign(new Error(message), { rpc: { code, message } });

async function answer(x, env, handle){
  const p = x.params || {};
  switch (x.method){
    case 'initialize': return {
      protocolVersion: PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'kernal', title: 'kERNAL', version: '1.1.0' },
      instructions: INSTRUCTIONS,
    };
    case 'ping': return {};
    case 'tools/list': return { tools: Object.entries(TOOLS).map(([name, [, , description, inputSchema, annotations]]) =>
      ({ name, description, inputSchema, annotations: { ...annotations, openWorldHint: false } })) };
    case 'tools/call': {
      const t = TOOLS[p.name];
      if (!t) throw fail(-32602, `No tool called ${p.name}.`);
      const [method, path] = t, args = p.arguments || {};
      const target = new URL('https://mcp.internal' + path);
      if (method === 'GET') for (const [k, v] of Object.entries(args)) if (v != null && v !== '') target.searchParams.set(k, String(v));
      const res = await handle(new Request(target, { method, headers: { 'Content-Type': 'application/json' },
        ...(method === 'GET' ? {} : { body: JSON.stringify(args) }) }), env, { internal: true });
      const r = await res.json().catch(() => ({ ok: false, error: 'The bridge sent back something unreadable.' }));
      const { ok, source, access, ...rest } = r;
      return { content: [{ type: 'text', text: JSON.stringify(rest) }], isError: ok === false };
    }
    default: throw fail(-32601, `Method not found: ${x.method}`);
  }
}
export const MCP_TOOLS = Object.keys(TOOLS);
