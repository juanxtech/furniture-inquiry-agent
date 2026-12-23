// The page where a person reads, edits and approves a draft.

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readDecision(body) {
  const input = body && typeof body === 'object' ? body : {};
  const draft_id = String(input.draft_id || '');
  const decision = String(input.decision || '');
  const text = String(input.text || '').trim().slice(0, 4000);
  const ok = UUID.test(draft_id) && ['approve', 'reject'].includes(decision) && (decision === 'reject' || text.length > 0);
  return { ok, draft_id: ok ? draft_id : null, decision, text };
}

const readDraftId = (query) => (UUID.test(String(query?.draft || '')) ? String(query.draft) : null);

const layout = (business, title, content) => `<!doctype html>
<html lang="${business.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;color:#14171f;background:#fafaf7;margin:0}
main{max-width:620px;margin:0 auto;padding:32px 16px}
h1{font-size:1.5rem;margin:0 0 16px}
h2{font-size:1rem;margin:24px 0 8px}
.message{background:#fff;border:1px solid #e4e4de;border-radius:8px;padding:12px 16px;margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere}
textarea{box-sizing:border-box;width:100%;min-height:220px;font:inherit;padding:12px 16px;border:1px solid #4a5160;border-radius:8px}
.actions{display:flex;gap:12px;flex-wrap:wrap;margin-top:16px}
button{font:inherit;font-weight:600;min-height:48px;padding:0 20px;border-radius:8px;border:1px solid #14171f;background:none;color:#14171f;cursor:pointer}
button.primary{background:#0f6b5c;border-color:#0f6b5c;color:#fff}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${content}</main></body></html>`;

function draftPage(draft, business) {
  const { page } = business;
  if (!draft || !draft.draft_id) return notice(business, page.not_found);
  if (draft.status !== 'pending') return notice(business, page.already_decided);
  const messages = (draft.conversation || []).map((m) => `<div class="message">${escapeHtml(m)}</div>`).join('');
  return layout(
    business,
    page.title.replace('{name}', () => draft.name || draft.contact),
    `<h2>${page.their_message}</h2>${messages}
<form method="post" action="approval">
<input type="hidden" name="draft_id" value="${escapeHtml(draft.draft_id)}">
<h2><label for="text">${page.your_reply}</label></h2>
<textarea id="text" name="text" required maxlength="4000">${escapeHtml(draft.body)}</textarea>
<div class="actions"><button class="primary" name="decision" value="approve">${page.approve}</button>
<button name="decision" value="reject">${page.discard}</button></div></form>`,
  );
}

const notice = (business, title, text = '') => layout(business, title, text ? `<p>${escapeHtml(text)}</p>` : '');

module.exports = { draftPage, notice, readDecision, readDraftId, escapeHtml };
