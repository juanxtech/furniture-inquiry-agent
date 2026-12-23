// First gate: turns whatever the channel sends into one shape, or rejects it.
// Runs before anything is stored, so bad input never costs a model call.

const MAX_TEXT = 4000;
const CHANNELS = ['form', 'whatsapp'];

const clean = (value, max) =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\u0000/g, '').trim().slice(0, max)
    : '';

// Same person, same key: phones lose spaces, dashes and the leading "+".
function contactKey(raw) {
  const value = clean(raw, 160).toLowerCase();
  if (value.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : '';
  const digits = value.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : '';
}

function normalize(body) {
  const input = body && typeof body === 'object' ? body : {};
  const message = {
    message_id: clean(input.message_id, 200),
    channel: clean(input.channel, 20).toLowerCase(),
    contact: contactKey(input.contact),
    name: clean(input.name, 120),
    text: clean(input.text, MAX_TEXT),
  };
  const errors = [];
  if (!message.message_id) errors.push('message_id is required');
  if (!CHANNELS.includes(message.channel)) errors.push(`channel must be one of: ${CHANNELS.join(', ')}`);
  if (!message.contact) errors.push('contact must be a phone number or an email');
  if (!message.text) errors.push('text is required');
  return { ok: errors.length === 0, errors, message };
}

module.exports = { normalize, contactKey };
