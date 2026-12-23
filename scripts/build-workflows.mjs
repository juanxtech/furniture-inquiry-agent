// Generates workflows/en and workflows/es from src/ and profiles/. The code inside each n8n Code node is the code the
// tests cover, so nobody edits logic in two places.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

export const DEFAULTS = {
  claude_url: 'https://api.anthropic.com/v1/messages',
  notify_url: 'https://example.com/notify',
  outbound_url: 'https://example.com/send',
  approval_url: 'http://localhost:5678/webhook/approval',
};
const CREDENTIALS = {
  webhook: ['httpHeaderAuth', 'inquiryWebhook', 'Inquiry webhook secret'],
  claude: ['httpHeaderAuth', 'inquiryClaude', 'Claude API key'],
  outbound: ['httpHeaderAuth', 'inquiryOutbound', 'Channel gateway token'],
  approval: ['httpBasicAuth', 'inquiryApproval', 'Approval page login'],
  db: ['postgres', 'inquiryDb', 'Inquiries database'],
};

const IMPORTS = {
  'normalize.js': [], 'request.js': [], 'decide.js': [], 'followup.js': ['decide.js'], 'approval.js': [],
};
function code(business, files, main) {
  const all = [...new Set(files.flatMap((f) => [...IMPORTS[f], f]))];
  const parts = [`// Generated from src/ and profiles/. Edit there and run: npm run build`, `const business = ${JSON.stringify(business, null, 2)};`, 'const loaded = {};'];
  for (const file of all) {
    parts.push(`loaded['./${file}'] = ((module, require) => {\n${read(`src/${file}`).trim()}\nreturn module.exports;\n})({ exports: {} }, (name) => loaded[name]);`);
  }
  parts.push(main.trim());
  return parts.join('\n\n');
}

const credential = (key) => {
  const [type, id, name] = CREDENTIALS[key];
  return { [type]: { id, name } };
};
const node = (name, type, typeVersion, position, parameters, extra = {}) => ({
  id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, type: `n8n-nodes-base.${type}`, typeVersion, position, parameters, ...extra,
});
const sql = (name, position, query, values, extra = {}) =>
  node(name, 'postgres', 2.6, position, { operation: 'executeQuery', query, options: { queryReplacement: `={{ [${values}] }}` } }, { credentials: credential('db'), ...extra });
const isTrue = (name, position, value) =>
  node(name, 'if', 2.2, position, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      combinator: 'and',
      conditions: [{ id: 'c1', leftValue: `={{ ${value} }}`, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
    },
    options: {},
  });
const respondJson = (name, position, status, body) =>
  node(name, 'respondToWebhook', 1.4, position, { respondWith: 'json', responseBody: `={{ JSON.stringify(${body}) }}`, options: { responseCode: status } });
const respondHtml = (name, position) =>
  node(name, 'respondToWebhook', 1.4, position, {
    respondWith: 'text', responseBody: '={{ $json.html }}',
    options: { responseHeaders: { entries: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }, { name: 'Cache-Control', value: 'no-store' }] } },
  });
const post = (name, position, url, body, extra = {}, options = {}) =>
  node(name, 'httpRequest', 4.2, position, {
    method: 'POST', url, sendBody: true, specifyBody: 'json', jsonBody: `={{ JSON.stringify(${body}) }}`, options: { timeout: 20000, ...options.http }, ...options.params,
  }, extra);
const headerAuth = (key) => ({ params: { authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth' }, credentials: credential(key) });
const settings = (position, values) =>
  node('Settings', 'set', 3.4, position, {
    assignments: { assignments: Object.entries(values).map(([name, value]) => ({ id: name, name, value, type: 'string' })) },
    includeOtherFields: false, options: {},
  });

// links: [from, to, output index]
const connect = (links) => {
  const out = {};
  for (const [from, to, index = 0] of links) {
    out[from] ??= { main: [] };
    while (out[from].main.length <= index) out[from].main.push([]);
    out[from].main[index].push({ node: to, type: 'main', index: 0 });
  }
  return out;
};
const workflow = (business, id, name, nodes, links) => ({
  id, name, active: false, nodes, connections: connect(links),
  settings: { executionOrder: 'v1', timezone: business.timezone },
});

export function buildWorkflows(language, overrides = {}) {
  const business = JSON.parse(read(`profiles/${language}.json`));
  const say = (key) => JSON.stringify(business.notify[key]);
  const js = (name, position, files, main) => node(name, 'code', 2, position, { jsCode: code(business, files, main) });
  const url = { ...DEFAULTS, ...overrides };
  const notifyUrl = "={{ $('Settings').first().json.notify_url }}";
  const keepGoing = { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 };

  const claude = headerAuth('claude');
  const intake = workflow(business, 'inquiryIntake0001', '1. Inquiry intake', [
    node('Message in', 'webhook', 2, [0, 0], { httpMethod: 'POST', path: 'inquiry', authentication: 'headerAuth', responseMode: 'responseNode', options: {} }, { webhookId: 'inquiry-intake', credentials: credential('webhook') }),
    settings([220, 0], { claude_url: url.claude_url, notify_url: url.notify_url, approval_url: url.approval_url }),
    js('Normalize', [440, 0], ['normalize.js'], `const { normalize } = loaded['./normalize.js'];\nreturn [{ json: normalize($('Message in').first().json.body) }];`),
    isTrue('Valid?', [660, 0], '$json.ok'),
    respondJson('Reject', [880, 200], 400, '{ ok: false, errors: $json.errors }'),
    sql('Save message', [880, 0], 'select * from record_inbound($1::jsonb)', 'JSON.stringify($json.message)'),
    isTrue('New message?', [1100, 0], '!$json.duplicate'),
    respondJson('Already received', [1320, 200], 200, '{ ok: true, duplicate: true }'),
    respondJson('Accept', [1320, 0], 202, '{ ok: true }'),
    js('Build request', [1540, 0], ['request.js'], `const { buildRequest } = loaded['./request.js'];\nreturn [{ json: { request: buildRequest($('Save message').first().json.conversation, business) } }];`),
    post('Read with Claude', [1760, 0], "={{ $('Settings').first().json.claude_url }}", '$json.request', { ...keepGoing, credentials: claude.credentials }, {
      http: { timeout: 60000 },
      params: {
        ...claude.params, sendHeaders: true,
        headerParameters: { parameters: [{ name: 'anthropic-version', value: '2026-10-21' }, { name: 'anthropic-beta', value: 'server-side-fallback-2026-07-01' }] },
      },
    }),
    js('Decide', [1980, 0], ['decide.js'], `
const { decide } = loaded['./decide.js'];
const saved = $('Save message').first().json;
const decision = decide({ response: $input.first().json, messages: saved.conversation, name: saved.name, business });
return [{ json: { inquiry_id: saved.inquiry_id, message_row: saved.message_row, ...decision } }];`),
    sql('Save decision', [2200, 0], 'select * from save_decision($1::jsonb)', 'JSON.stringify($json)'),
    isTrue('Still current?', [2420, 0], '!$json.stale'),
    post('Tell the team', [2640, 0], notifyUrl, `$json.draft_id
  ? { text: ${say('draft')}, link: $('Settings').first().json.approval_url + '?draft=' + $json.draft_id }
  : { text: ${say('person')}, reason: $('Decide').first().json.reason, contact: $('Normalize').first().json.message.contact }`, keepGoing),
  ], [
    ['Message in', 'Settings'], ['Settings', 'Normalize'], ['Normalize', 'Valid?'],
    ['Valid?', 'Save message', 0], ['Valid?', 'Reject', 1],
    ['Save message', 'New message?'], ['New message?', 'Accept', 0], ['New message?', 'Already received', 1],
    ['Accept', 'Build request'], ['Build request', 'Read with Claude'], ['Read with Claude', 'Decide'],
    ['Decide', 'Save decision'], ['Save decision', 'Still current?'], ['Still current?', 'Tell the team', 0],
  ]);

  const page = (method) => node(method === 'GET' ? 'Open draft' : 'Decision in', 'webhook', 2, [0, method === 'GET' ? 0 : 360],
    { httpMethod: method, path: 'approval', authentication: 'basicAuth', responseMode: 'responseNode', options: {} },
    { webhookId: `inquiry-approval-${method.toLowerCase()}`, credentials: credential('approval') });
  const outbound = headerAuth('outbound');
  const approval = workflow(business, 'inquiryApproval01', '2. Human approval', [
    page('GET'),
    js('Read link', [220, 0], ['approval.js'], `const { readDraftId } = loaded['./approval.js'];\nreturn [{ json: { draft_id: readDraftId($input.first().json.query) } }];`),
    sql('Load draft', [440, 0], 'select * from get_draft($1::uuid)', '$json.draft_id', { alwaysOutputData: true }),
    js('Draft page', [660, 0], ['approval.js'], `const { draftPage } = loaded['./approval.js'];\nreturn [{ json: { html: draftPage($input.first().json, business) } }];`),
    respondHtml('Show page', [880, 0]),

    page('POST'),
    settings([220, 360], { outbound_url: url.outbound_url }),
    js('Read decision', [440, 360], ['approval.js'], `const { readDecision } = loaded['./approval.js'];\nreturn [{ json: readDecision($('Decision in').first().json.body) }];`),
    isTrue('Valid decision?', [660, 360], '$json.ok'),
    sql('Decide draft', [880, 360], 'select * from decide_draft($1::jsonb)', 'JSON.stringify($json)'),
    isTrue('Send it?', [1100, 360], "$json.outcome === 'send'"),
    // One attempt on purpose: after a timeout we cannot know if the customer got it.
    post('Send to customer', [1320, 360], "={{ $('Settings').first().json.outbound_url }}", '{ id: $json.draft_id, channel: $json.channel, to: $json.contact, text: $json.body }',
      { onError: 'continueRegularOutput', credentials: outbound.credentials }, { params: outbound.params, http: { response: { response: { fullResponse: true } } } }),
    sql('Record delivery', [1540, 360], 'select * from record_delivery($1::jsonb)', "JSON.stringify({ draft_id: $('Decide draft').first().json.draft_id, ok: $json.statusCode >= 200 && $json.statusCode < 300 })"),
    js('Result page', [1760, 460], ['approval.js'], `
const { notice } = loaded['./approval.js'];
const item = $input.first().json;
const { page } = business;
const html = item.delivered === true ? notice(business, page.sent)
  : item.delivered === false ? notice(business, page.send_failed, page.send_failed_detail)
  : item.outcome === 'rejected' ? notice(business, page.discarded, page.discarded_detail)
  : item.outcome === 'already_decided' ? notice(business, page.already_decided)
  : notice(business, page.unreadable, page.unreadable_detail);
return [{ json: { html } }];`),
    respondHtml('Show result', [1980, 460]),
  ], [
    ['Open draft', 'Read link'], ['Read link', 'Load draft'], ['Load draft', 'Draft page'], ['Draft page', 'Show page'],
    ['Decision in', 'Settings'], ['Settings', 'Read decision'], ['Read decision', 'Valid decision?'],
    ['Valid decision?', 'Decide draft', 0], ['Valid decision?', 'Result page', 1],
    ['Decide draft', 'Send it?'], ['Send it?', 'Send to customer', 0], ['Send it?', 'Result page', 1],
    ['Send to customer', 'Record delivery'], ['Record delivery', 'Result page'], ['Result page', 'Show result'],
  ]);

  const followups = workflow(business, 'inquiryFollowup01', '3. Follow-up', [
    node('Working hours', 'scheduleTrigger', 1.2, [0, 0], { rule: { interval: [{ field: 'cronExpression', expression: overrides.cron ?? '0 9-18 * * 1-6' }] } }),
    settings([220, 0], { notify_url: url.notify_url, approval_url: url.approval_url }),
    node('Who went quiet', 'postgres', 2.6, [440, -100], { operation: 'executeQuery', query: 'select * from due_followups($1, $2)', options: { queryReplacement: `={{ [${business.followup_after_hours}, ${business.max_followups}] }}` } }, { credentials: credential('db') }),
    js('Write follow-up', [660, -100], ['followup.js'], `
const { followup } = loaded['./followup.js'];
return $input.all()
  .filter((item) => item.json.inquiry_id)
  .map(({ json }) => ({ json: { inquiry_id: json.inquiry_id, body: followup({ ...json, business }) } }))
  .filter((item) => item.json.body);`),
    sql('Save follow-up', [880, -100], 'select * from save_followup($1::bigint, $2)', '$json.inquiry_id, $json.body'),
    isTrue('Draft saved?', [1100, -100], '!!$json.draft_id'),
    post('Ask for approval', [1320, -100], notifyUrl, `{ text: ${say('followup')}, link: $('Settings').first().json.approval_url + '?draft=' + $json.draft_id }`, keepGoing),
    sql('Rescue stuck', [440, 120], 'select * from rescue_stuck($1)', '10'),
    isTrue('Any?', [660, 120], '!!$json.inquiry_id'),
    post('Tell the team', [880, 120], notifyUrl, `{ text: ${say('person')}, reason: 'not_processed', contact: $json.contact }`, keepGoing),
  ], [
    ['Working hours', 'Settings'], ['Settings', 'Who went quiet'], ['Who went quiet', 'Write follow-up'],
    ['Write follow-up', 'Save follow-up'], ['Save follow-up', 'Draft saved?'], ['Draft saved?', 'Ask for approval', 0],
    ['Settings', 'Rescue stuck'], ['Rescue stuck', 'Any?'], ['Any?', 'Tell the team', 0],
  ]);

  return { '1-intake.json': intake, '2-approval.json': approval, '3-follow-up.json': followups };
}

export function writeWorkflows(directory, language, overrides) {
  mkdirSync(directory, { recursive: true });
  for (const [file, content] of Object.entries(buildWorkflows(language, overrides))) {
    writeFileSync(path.join(directory, file), JSON.stringify(content, null, 2) + '\n');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const language of ['en', 'es']) writeWorkflows(path.join(root, 'workflows', language), language);
  console.log('workflows/ updated');
}
