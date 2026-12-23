# Furniture inquiry agent

n8n workflows that read customer inquiries, ask for the data that is missing, and leave the final word to a person.

## The problem

A custom furniture workshop pays for ads, and the ads bring messages like "hola, cuánto sale un placard?". Nobody can quote that. Someone has to answer, ask for measurements, ask for the delivery area, and remember to write again when the customer goes quiet. When that person is busy in the workshop, the lead is lost, and so is the money spent to get it.

This project handles that first exchange. Its goal is to turn a vague message into an inquiry that is ready to quote.

**Status:** working demo with a made-up workshop and made-up messages. It is not running in a business yet, so there are no conversion results to show. The workflows pass their end-to-end test in a real n8n. The model evals are written but have not been run yet, so there is no accuracy figure either.

## How it works

```mermaid
flowchart LR
  A[Form or WhatsApp] --> B[Check and store]
  B --> C[Claude extracts facts]
  C --> D{Rules in code}
  D -->|Data missing| E[Draft with questions]
  D -->|Complete| F[Draft: quote on its way]
  D -->|Complaint, order, doubt| P[Person]
  E --> G[Person edits and approves]
  F --> G
  G --> H[Customer]
  H -->|No answer in 48 h| I[Follow-up draft]
  I --> G
```

| Workflow | What it does |
| --- | --- |
| `1-intake` | Receives the message, stores it, reads it with Claude and applies the rules |
| `2-approval` | A small page where a person edits, approves or discards each draft |
| `3-follow-up` | Drafts up to two follow-ups, and hands over any inquiry that got stuck |

## Decisions

**The model reads, the code decides.** Claude turns a message into fields: product, measurements, area, intent. It never writes to the customer. What to ask, when to stop and who takes over are plain JavaScript rules in [`src/decide.js`](src/decide.js), each with a test. A prompt can be talked into promising a price. This code has no way to do it.

**Every measurement needs proof.** The model must also return the exact words it took the measurements and the area from. If the customer never wrote those words, the code drops the value and asks. A wrong measurement in furniture is expensive, and one extra question is not.

**Failure means a person, never silence.** If the API is down, the model declines or the output is unusable, the team gets the inquiry. If n8n itself stops halfway, the follow-up workflow finds the inquiry and hands it over.

**Nothing is sent twice.** Repeated deliveries are stored once. A double click on "approve" sends one message. A delivery that times out is not retried, because the customer may already have it, so a person checks.

**Messages can arrive while the model is reading.** People write three short messages in a row. Each reading remembers the last message it saw, and an outdated one is discarded.

**One source for the logic.** The code inside the n8n nodes is generated from `src/` with `npm run build`, so the tests cover what really runs.

## Run it

You need Docker, Node 22 or later, and a Claude API key.

1. Copy `.env.example` to `.env`, fill in both values, and run `docker compose up -d`.
2. Open http://localhost:5678 and create your n8n user.
3. Import the workflows: `docker compose exec n8n n8n import:workflow --separate --input=/workflows`
4. In n8n, create these credentials and select them in the nodes that ask for them:

| Credential | Type | Value |
| --- | --- | --- |
| Inquiry webhook secret | Header Auth | `x-webhook-secret` and a secret of your own |
| Claude API key | Header Auth | `x-api-key` and your key |
| Channel gateway token | Header Auth | The header your WhatsApp or email gateway expects |
| Approval page login | Basic Auth | User and password for your team |
| Inquiries database | Postgres | Host `db`, database and user `inquiries`, your `DB_PASSWORD`, SSL disabled |

5. In the **Settings** node of each workflow, set where to notify the team and where to send approved messages. Both are plain JSON webhooks, so any channel works.
6. Publish the three workflows and send a message:

```bash
curl -X POST http://localhost:5678/webhook/inquiry \
  -H "Content-Type: application/json" -H "x-webhook-secret: YOUR_SECRET" \
  -d '{"message_id":"1","channel":"form","contact":"ana@example.com","name":"Ana","text":"Hola, cuánto sale un placard?"}'
```

The workshop's products, areas and limits are in [`src/business.json`](src/business.json). Run `npm run build` after a change and import again.

## Tests

- `npm test` checks the rules. It takes a second and needs no accounts.
- `scripts/e2e.mjs` runs the three workflows in a real n8n with a real PostgreSQL: duplicates, double clicks, messages that cross, API outages, failed deliveries and follow-ups. Claude is replaced by a local stub, so this checks the workflows and not the model.
- `npm run eval` checks the model. It sends the 24 labelled messages in [`evals/cases.json`](evals/cases.json) to Claude and scores each field, including typos, corrections, mixed units and prompt injection. It needs credentials and spends tokens. Add a number to repeat each case, as in `npm run eval -- 3`.

## Known limits

- It reads text only. Photos and voice notes need a person.
- Questions about materials do not get an answer in the draft. The person approving adds it.
- The approval page has one shared login, so the log says what was decided but not who decided it.
- Before going live, the evals should include real messages, with personal data removed.

## Stack

n8n, PostgreSQL, JavaScript, Claude (Opus 5.6, structured outputs), Docker.

Built by [Juan Urriza](https://juanurriza.com/portfolio).
