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
  String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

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

const QUESTIONS = {
  product: '¿Qué mueble necesitás?',
  measures: '¿Qué medidas tiene el espacio? Con el ancho y el alto aproximados alcanza.',
  zone: '¿En qué zona sería la entrega?',
};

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
  return [`Hola${who ? ` ${who}` : ''}, gracias por escribir a ${business.name}.`, ...lines].join('\n\n');
}

const PRICE_LINE = 'El precio depende de las medidas y los materiales, así que te lo pasamos en el presupuesto.';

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
  const price = facts.asks_price ? [PRICE_LINE] : [];

  if (missing.length > 0) {
    const questions = missing.slice(0, business.max_questions).map((key) => QUESTIONS[key]);
    const intro = questions.length > 1 ? 'Para preparar tu presupuesto necesitamos dos datos:' : 'Para preparar tu presupuesto nos falta un dato:';
    const lines = [...price, [intro, ...questions].join('\n')];
    return { route: 'ask', reason: 'missing_data', facts, missing, dropped, draft: compose({ name, lines, business }) };
  }
  const lines = [...price, 'Ya tenemos lo que hace falta. Preparamos el presupuesto y te lo mandamos por acá.'];
  return { route: 'quote', reason: 'complete', facts, missing, dropped, draft: compose({ name, lines, business }) };
}

module.exports = { decide, verify, readExtraction, missingFacts, compose };
