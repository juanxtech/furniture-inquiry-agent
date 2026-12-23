// Text for customers who stopped answering. A person still approves it.
const { compose } = require('./decide.js');

function followup({ name, followups, business }) {
  const text = business.texts.followups[followups];
  if (!text || followups >= business.max_followups) return null;
  return compose({ name, lines: [text], business });
}

module.exports = { followup };
