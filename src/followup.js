// Text for customers who stopped answering. A person still approves it.
const { compose } = require('./decide.js');

const TEXTS = [
  '¿Pudiste ver nuestro mensaje? Con esos datos ya te preparamos el presupuesto.',
  'Te escribimos por última vez por este presupuesto. Si más adelante querés retomarlo, respondé este mensaje y seguimos.',
];

function followup({ name, followups, business }) {
  const text = TEXTS[followups];
  if (!text || followups >= business.max_followups) return null;
  return compose({ name, lines: [text], business });
}

module.exports = { followup };
