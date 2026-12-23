// End-to-end test: real n8n, real PostgreSQL, and a local stub in place of Claude, the
// team chat and the customer channel. It checks the plumbing, not the quality of the
// model's reading. For that, see evals/.
//
// n8n and PostgreSQL are heavy, so they live in a folder of their own:
//   mkdir ../n8n-lab && cd ../n8n-lab && npm init -y && npm i n8n embedded-postgres
//   LAB=../n8n-lab node scripts/e2e.mjs        (English)
//   LAB=../n8n-lab node scripts/e2e.mjs es     (Spanish)
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { writeWorkflows } from './build-workflows.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lab = path.resolve(process.env.LAB ?? '../n8n-lab');
const labRequire = createRequire(path.join(lab, 'package.json'));
const { default: EmbeddedPostgres } = await import(pathToFileURL(labRequire.resolve('embedded-postgres')).href);
const work = mkdtempSync(path.join(tmpdir(), 'inquiry-e2e-'));
const language = process.argv[2] ?? 'en';
const profile = JSON.parse(readFileSync(path.join(root, 'profiles', `${language}.json`), 'utf8'));
const say = {
  en: { first: 'Hi, how much is a wardrobe?', price: 'how much', size: '8 ft x 7 ft', width: 243.8, height: 213.4, place: 'Evanston', second: "It's 8 ft x 7 ft, for Evanston", slow: 'SLOW hi, a wardrobe', short: 'a wardrobe', bad: 'It came with a broken drawer', drawer: 'drawer', edited: 'Text edited by a person' },
  es: { first: 'Hola, cuánto sale un placard?', price: 'sale', size: '2,40 x 2,60', width: 240, height: 260, place: 'Olivos', second: 'Es de 2,40 x 2,60 para Olivos', slow: 'SLOW hola, un placard', short: 'un placard', bad: 'Vino con un cajón roto', drawer: 'cajón', edited: 'Texto editado por una persona' },
}[language];
// Each language has its own ports, so both can run at the same time.
const first = language === 'es' ? 5700 : 5690;
const PORT = { n8n: first, broker: first + 1, stub: first + 2, db: first + 3 };
const base = `http://127.0.0.1:${PORT.n8n}/webhook`;
const stub = `http://127.0.0.1:${PORT.stub}`;
const SECRET = 'e2e-only';
const asHtml = (text) => text.replace(/'/g, '&#39;');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, check, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

// --- Stub: canned readings, keyed by words in the message ---
const seen = { claude: [], notify: [], send: [] };
let sendStatus = 200;
const facts = (f) => ({
  intent: 'quote', product: null, width_cm: null, height_cm: null, depth_cm: null, measures_quote: null,
  zone: null, zone_quote: null, asks_price: false, ...f,
});
function reading(text) {
  if (text.includes('REFUSE')) return { stop_reason: 'refusal', data: '' };
  if (text.includes(say.drawer)) return { data: facts({ intent: 'complaint' }) };
  const full = text.includes(say.size);
  return { data: facts({ product: profile.products[0], asks_price: text.includes(say.price), ...(full && { width_cm: say.width, height_cm: say.height, measures_quote: say.size, zone: profile.served_zones[1], zone_quote: say.place }) }) };
}
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk)).on('end', async () => {
    const body = JSON.parse(raw || '{}');
    const reply = (status, json) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
    if (req.url === '/claude') {
      seen.claude.push({ headers: req.headers, body });
      const text = body.messages[0].content;
      if (text.includes('OVERLOADED')) return reply(529, { type: 'error', error: { type: 'overloaded_error', message: 'x' } });
      if (text.includes('SLOW') && !text.includes(say.size)) await sleep(3000);
      const { data, stop_reason = 'end_turn' } = reading(text);
      return reply(200, { type: 'message', stop_reason, content: data ? [{ type: 'text', text: JSON.stringify(data) }] : [] });
    }
    if (req.url === '/notify') seen.notify.push(body);
    if (req.url === '/send') { seen.send.push({ auth: req.headers.authorization, ...body }); return reply(sendStatus, {}); }
    reply(200, {});
  });
});

const env = {
  ...process.env, N8N_USER_FOLDER: work, N8N_PORT: String(PORT.n8n), N8N_LISTEN_ADDRESS: '127.0.0.1', N8N_RUNNERS_BROKER_PORT: String(PORT.broker),
  N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_TEMPLATES_ENABLED: 'false', N8N_PERSONALIZATION_ENABLED: 'false',
  N8N_ENCRYPTION_KEY: 'e2e-only-key', GENERIC_TIMEZONE: 'America/Argentina/Buenos_Aires', N8N_LOG_LEVEL: 'warn',
};
const n8nBin = path.join(lab, 'node_modules/n8n/bin/n8n');
function n8n(...args) {
  const run = spawnSync(process.execPath, [n8nBin, ...args], { env, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`n8n ${args.join(' ')}\n${run.stdout}\n${run.stderr}`);
}

const database = new EmbeddedPostgres({
  databaseDir: path.join(work, 'pg'), user: 'postgres', password: SECRET, port: PORT.db, persistent: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {},
});
let app, db, log = '';
let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok    ${name}`); } catch (error) { failed += 1; console.log(`FAIL  ${name}\n      ${error.message}`); }
}

let counter = 0;
const inquiry = (text, extra = {}, secret = SECRET) => fetch(`${base}/inquiry`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-secret': secret },
  body: JSON.stringify({ message_id: `m${(counter += 1)}`, channel: 'whatsapp', contact: `+54 9 11 5555 ${1000 + counter}`, name: 'Ana Test', text, ...extra }),
});
const login = { Authorization: `Basic ${Buffer.from(`team:${SECRET}`).toString('base64')}` };
const decideOn = (link, fields) => fetch(link, { method: 'POST', headers: login, body: new URLSearchParams({ draft_id: new URL(link).searchParams.get('draft'), ...fields }) });
const row = async (sql, values) => (await db.query(sql, values)).rows[0];
const byContact = (contact) => row('select * from inquiries where contact = $1 order by id desc limit 1', [contact.replace(/\D/g, '')]);
const linkFor = async (contact) => {
  const { id } = await byContact(contact);
  const draft = await until('draft', () => row("select id from drafts where inquiry_id = $1 and status = 'pending'", [id]));
  return until('notification', async () => seen.notify.find((n) => n.link?.endsWith(draft.id))?.link);
};

try {
  console.time('setup');
  server.listen(PORT.stub, '127.0.0.1');
  await database.initialise();
  await database.start();
  db = database.getPgClient();
  await db.connect();
  await db.query(readFileSync(path.join(root, 'db/schema.sql'), 'utf8'));

  const header = (id, name, data) => ({ id, name, type: 'httpHeaderAuth', data });
  writeFileSync(path.join(work, 'credentials.json'), JSON.stringify([
    header('inquiryWebhook', 'Inquiry webhook secret', { name: 'x-webhook-secret', value: SECRET }),
    header('inquiryClaude', 'Claude API key', { name: 'x-api-key', value: SECRET }),
    header('inquiryOutbound', 'Channel gateway token', { name: 'Authorization', value: `Bearer ${SECRET}` }),
    { id: 'inquiryApproval', name: 'Approval page login', type: 'httpBasicAuth', data: { user: 'team', password: SECRET } },
    { id: 'inquiryDb', name: 'Inquiries database', type: 'postgres', data: { host: '127.0.0.1', port: PORT.db, database: 'postgres', user: 'postgres', password: SECRET, ssl: 'disable', sshTunnel: false } },
  ]));
  const flows = path.join(work, 'flows');
  writeWorkflows(flows, language, {
    claude_url: `${stub}/claude`, notify_url: `${stub}/notify`, outbound_url: `${stub}/send`, approval_url: `${base}/approval`, cron: '*/4 * * * * *',
  });
  n8n('import:credentials', `--input=${path.join(work, 'credentials.json')}`);
  n8n('import:workflow', '--separate', `--input=${flows}`);
  for (const id of ['inquiryIntake0001', 'inquiryApproval01', 'inquiryFollowup01']) n8n('publish:workflow', `--id=${id}`);
  app = spawn(process.execPath, [n8nBin, 'start'], { env });
  app.stdout.on('data', (d) => (log += d));
  app.stderr.on('data', (d) => (log += d));
  await until('n8n to be ready', async () => (await inquiry('', { channel: 'x' })).status === 400, 90000);
  console.timeEnd('setup');

  await check('rejects a caller without the secret', async () => assert.equal((await inquiry('hi', {}, 'wrong')).status, 403));
  await check('rejects bad input before any model call', async () => {
    const response = await inquiry('hi', { contact: 'nobody' });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).errors.length, 1);
    assert.equal(seen.claude.length, 0);
  });

  const ana = { contact: '+54 9 11 5555-0101', message_id: 'ana-1' };
  await check('asks for the missing data and waits for a person', async () => {
    assert.equal((await inquiry(say.first, ana)).status, 202);
    await linkFor(ana.contact);
    assert.equal((await byContact(ana.contact)).status, 'waiting_approval');
    assert.equal(seen.send.length, 0);
    assert.equal(seen.claude[0].headers['anthropic-version'], '2026-10-21');
    assert.equal(seen.claude[0].headers['x-api-key'], SECRET);
  });
  await check('the same delivery twice is handled once', async () => {
    const calls = seen.claude.length;
    const response = await inquiry(say.first, ana);
    assert.equal((await response.json()).duplicate, true);
    await sleep(500);
    assert.equal(seen.claude.length, calls);
  });
  await check('the approval page needs a login and shows the draft', async () => {
    const link = await linkFor(ana.contact);
    assert.equal((await fetch(link)).status, 401);
    const page = await fetch(link, { headers: login });
    assert.match(page.headers.get('content-type'), /text\/html/);
    const html = await page.text();
    assert.ok(html.includes(say.first) && html.includes(profile.texts.ask_measures));
    assert.ok((await (await fetch(`${base}/approval?draft=nope`, { headers: login })).text()).includes(asHtml(profile.page.not_found)));
  });
  await check('sends the edited text once, even with a double click', async () => {
    const link = await linkFor(ana.contact);
    const fields = { decision: 'approve', text: say.edited };
    const pages = await Promise.all([decideOn(link, fields), decideOn(link, fields)]).then((all) => Promise.all(all.map((r) => r.text())));
    assert.equal(seen.send.length, 1);
    assert.equal(seen.send[0].text, fields.text);
    assert.equal(seen.send[0].auth, `Bearer ${SECRET}`);
    assert.equal(pages.filter((p) => p.includes(profile.page.sent)).length, 1);
    assert.equal((await byContact(ana.contact)).status, 'waiting_customer');
  });
  await check('a second message completes the same inquiry', async () => {
    await inquiry(say.second, { ...ana, message_id: 'ana-2' });
    const link = await linkFor(ana.contact);
    await decideOn(link, { decision: 'approve', text: 'Done' });
    assert.equal((await byContact(ana.contact)).status, 'ready_to_quote');
    assert.equal((await row('select count(*)::int n from inquiries where contact = $1', ['5491155550101'])).n, 1);
  });
  await check('a slow, outdated reading does not overwrite a newer one', async () => {
    const leo = { contact: '+54 9 11 5555-0202' };
    await inquiry(say.slow, leo);
    await inquiry(say.second, leo);
    await until('stale event', () => row("select 1 from events where type = 'stale_decision'"));
    const { id, facts: saved } = await byContact(leo.contact);
    assert.equal(saved.width_cm, say.width);
    assert.equal((await row('select count(*)::int n from drafts where inquiry_id = $1', [id])).n, 1);
  });
  for (const [name, text, reason] of [
    ['a complaint', say.bad, 'complaint'], ['a refusal', 'REFUSE', 'model_refusal'], ['an API outage', 'OVERLOADED', 'model_api_error'],
  ]) {
    await check(`${name} goes to a person`, async () => {
      const contact = `+54 9 11 5555-03${counter}`;
      await inquiry(text, { contact });
      const digits = contact.replace(/\D/g, '');
      const notice = await until('notification', async () => seen.notify.find((n) => n.contact === digits));
      assert.equal(notice.reason, reason);
      assert.equal((await byContact(contact)).status, 'with_person');
    });
  }
  await check('a failed delivery is recorded and goes to a person', async () => {
    const contact = '+54 9 11 5555-0404';
    await inquiry(say.short, { contact });
    const link = await linkFor(contact);
    sendStatus = 500;
    const page = await (await decideOn(link, { decision: 'approve', text: 'Hi' })).text();
    sendStatus = 200;
    assert.ok(page.includes(asHtml(profile.page.send_failed)));
    assert.equal((await byContact(contact)).status, 'with_person');
  });
  await check('a rejected draft is never sent', async () => {
    const contact = '+54 9 11 5555-0505';
    await inquiry(say.short, { contact });
    const sent = seen.send.length;
    assert.ok((await (await decideOn(await linkFor(contact), { decision: 'reject' })).text()).includes(profile.page.discarded));
    assert.equal(seen.send.length, sent);
  });
  await check('follows up twice after 48 h, then stops', async () => {
    const contact = '+54 9 11 5555-0606';
    await inquiry(say.short, { contact });
    await decideOn(await linkFor(contact), { decision: 'approve', text: 'Hi' });
    const age = () => db.query("update inquiries set last_outbound_at = now() - interval '49 hours', last_inbound_at = now() - interval '50 hours' where contact = $1", [contact.replace(/\D/g, '')]);
    for (const words of profile.texts.followups) {
      await age();
      const link = await linkFor(contact);
      assert.ok((await (await fetch(link, { headers: login })).text()).includes(asHtml(words)));
      await decideOn(link, { decision: 'approve', text: 'Follow-up' });
    }
    await age();
    await sleep(5000);
    const after = await byContact(contact);
    assert.equal(after.followups, 2);
    assert.equal(after.status, 'waiting_customer');
  });
  await check('an inquiry nobody finished reading is rescued', async () => {
    await db.query("insert into inquiries (contact, channel, last_inbound_at) values ('5491155550707', 'form', now() - interval '11 minutes')");
    await until('rescue', async () => seen.notify.find((n) => n.contact === '5491155550707' && n.reason === 'not_processed'));
  });
} catch (error) {
  failed += 1;
  console.error(error);
} finally {
  if (failed) console.log(`\n--- n8n log ---\n${log.slice(-6000)}`);
  if (app) { const gone = new Promise((r) => app.once('exit', r)); app.kill(); await Promise.race([gone, sleep(5000)]); }
  await db?.end().catch(() => {});
  await database.stop().catch(() => {});
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  console.log(failed ? `\n${failed} failed` : '\nAll passed');
  process.exit(failed ? 1 : 0);
}
