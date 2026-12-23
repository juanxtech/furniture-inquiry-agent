// The model reads. This file decides. Every rule that affects the customer lives here,
// in plain code, and has a test.

// --- 1. Read the API response without trusting it ---

function readExtraction(response) {
  if (!response || response.type !== 'message' || !Array.isArray(response.content)) {
    return { ok: false, reason: 'api_error' };
  }
  // refusal, max_tokens and schema_enforcement_failed all mean the content is not usable.
  if (response.stop_reason !== 'end_turn') return { ok: false, reason: response.stop_reason || 'no_stop_reason' };
  const text = response.content.filter((block) => block.type === 'text').pop();
  try {
    const data = JSON.parse(text.text);
    if (!data || typeof data !== 'object' || typeof data.intent !== 'string') throw new Error('shape');
    return { ok: true, data };
  } catch (error) {
    return { ok: false, reason: 'invalid_json' };
  }
}

// --- 2. Keep only what the customer really said ---

const fold = (text) =>
  String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[\u2018\u2019\u2032]/g, "'").replace(/[\u201c\u201d\u2033]/g, '"').toLowerCase().replace(/\s+/g, ' ').trim();

const saidByCustomer = (quote, messages) => {
  const wanted = quote ? fold(quote) : '';
  return wanted.length > 0 && messages.some((message) => fold(message).includes(wanted));
};

function verify(data, messages, business) {
  const facts = { ...data };
  const dropped = [];
  const sizes = ['width_cm', 'height_cm', 'depth_cm'];

  if (sizes.some((key) => facts[key] != null) && !saidByCustomer(facts.measures_quote, messages)) {
    sizes.forEach((key) => (facts[key] = null));
    dropped.push('measures_without_evidence');
  }
  for (const key of sizes) {
    if (facts[key] == null) continue;
    if (typeof facts[key] !== 'number' || facts[key] < business.min_cm || facts[key] > business.max_cm) {
      facts[key] = null;
      dropped.push(`${key}_out_of_range`);
    }
  }
  if (facts.zone != null && !saidByCustomer(facts.zone_quote, messages)) {
    facts.zone = null;
    dropped.push('zone_without_evidence');
  }
  return { facts, dropped };
}

// --- 3. Decide what happens next ---

function missingFacts(facts) {
  const missing = [];
  if (!facts.product) missing.push('product');
  if (facts.width_cm == null || facts.height_cm == null) missing.push('measures');
  if (!facts.zone) missing.push('zone');
  return missing;
}

const firstName = (name) => {
  const word = String(name || '').trim().split(/\s+/)[0] || '';
  return /^[\p{L}'-]{2,20}$/u.test(word) ? word : '';
};

function compose({ name, lines, business }) {
  const who = firstName(name);
  const greeting = (who ? business.texts.greeting : business.texts.greeting_no_name)
    .replace('{name}', who)
    .replace('{business}', business.name);
  return [greeting, ...lines].join('\n\n');
}

function toPerson(reason, extra = {}) {
  return { route: 'person', reason, facts: null, missing: [], dropped: [], draft: null, ...extra };
}

function decide({ response, messages, name, business }) {
  const read = readExtraction(response);
  if (!read.ok) return toPerson(`model_${read.reason}`);

  const { facts, dropped } = verify(read.data, messages, business);
  if (facts.intent !== 'quote') return toPerson(facts.intent, { facts, dropped });
  if (facts.zone === 'outside') return toPerson('outside_area', { facts, dropped });

  const missing = missingFacts(facts);
  const { texts } = business;
  const price = facts.asks_price ? [texts.price] : [];

  if (missing.length > 0) {
    const questions = missing.slice(0, business.max_questions).map((key) => texts[`ask_${key}`]);
    const intro = questions.length > 1 ? texts.need_many : texts.need_one;
    const lines = [...price, [intro, ...questions].join('\n')];
    return { route: 'ask', reason: 'missing_data', facts, missing, dropped, draft: compose({ name, lines, business }) };
  }
  const lines = [...price, texts.complete];
  return { route: 'quote', reason: 'complete', facts, missing, dropped, draft: compose({ name, lines, business }) };
}

module.exports = { decide, verify, readExtraction, missingFacts, compose };
