# Furniture inquiry agent

An n8n project for custom furniture workshops. It reads the messages that come in from ads, asks the customer for the measurements and delivery area when they are missing, and writes again if there is no answer. Someone on the team approves every message before it goes out.

![Approval page with the customer's message, the drafted reply and the approve and discard buttons](docs/approval.png)

*The page where the team approves a reply. The workshop and the customer are made up.*

## The business problem

A workshop pays for ads and gets messages like "Hi, how much is a wardrobe?". There is no way to quote that. Someone has to ask for the size and the delivery area, wait, and remember to write again two days later.

That work usually falls on the same person who measures, builds and installs. Replies go out late, nobody follows up, and an inquiry that cost money goes cold.

## What changes for the business

| | By hand | With this project |
| --- | --- | --- |
| First reply | When someone has a free moment | A draft is ready to approve shortly after the message arrives |
| Missing measurements or area | Each person asks in their own way, or forgets | The same questions every time, two at most |
| Customer goes quiet | Depends on someone's memory | A follow-up is drafted after 48 hours, twice at most |
| Complaints | Mixed in with new inquiries | Sent straight to a person, with no automatic reply |
| Knowing what happened | Scrolling through chats | Every inquiry has a status and a history in the database |

This is a working demo. No workshop uses it yet, so I have no sales results to show. In a real one I would compare these numbers before and after:

- time from the customer's message to the first reply
- share of inquiries that end up with everything needed to quote
- share of quiet customers who answer a follow-up
- ad spend per inquiry that is ready to quote

## An example

1. Anna writes: "Hi, how much is a wardrobe?"
2. Claude picks out the facts: she wants a quote for a wardrobe, and gave no size or area.
3. The rules see that two things are missing and draft the reply in the screenshot above.
4. Someone reads it, changes it if needed, and approves it.
5. Anna answers: "It's 8 ft x 7 ft, for Evanston".
6. The inquiry now has everything, so the next draft tells her the quote is on its way. Once it is sent, the inquiry is marked as ready to quote.

If Anna doesn't answer in step 5, a follow-up is drafted after 48 hours.

## The workflows

**1. Intake.** Checks and saves the message, sends it to Claude, applies the rules and tells the team.

![Intake workflow in n8n](docs/1-intake.png)

**2. Approval.** Shows the draft to the team and sends it once it is approved.

![Approval workflow in n8n](docs/2-approval.png)

**3. Follow-up.** Runs every hour during working hours. It looks for customers who went quiet, and for inquiries that got stuck because something failed.

![Follow-up workflow in n8n](docs/3-follow-up.png)

## English and Spanish

I'm from Buenos Aires, where a customer would write "Hola, cuánto sale un placard de 2,40 x 2,60?". The project works in either language, one at a time. Everything that depends on it is in a profile:

| | [`profiles/en.json`](profiles/en.json) | [`profiles/es.json`](profiles/es.json) |
| --- | --- | --- |
| Made-up workshop | Northside Woodworks, Chicago | Taller Norte, Buenos Aires |
| Workflows to import | [`workflows/en`](workflows/en) | [`workflows/es`](workflows/es) |
| Sample messages for the evals | [`evals/cases.en.json`](evals/cases.en.json) | [`evals/cases.es.json`](evals/cases.es.json) |

Customers can write sizes in feet, inches, metres, centimetres or millimetres. They are stored in centimetres. Adapting this to another workshop means editing a profile, not the workflows.

## Why I built it this way

### Claude doesn't write to customers

It only fills in fields: product, measurements, area and type of message. What to answer is decided by JavaScript in [`src/decide.js`](src/decide.js), using fixed texts. Whatever a customer writes, the drafts have no text that states a price.

### Measurements have to appear in the message

A wrong measurement can end in a piece of furniture that doesn't fit. Claude has to copy the exact words where it found the size. If those words aren't in the conversation, the size is thrown away and the customer gets asked.

### Someone always finds out when it fails

If the Claude API is down or returns something unusable, the inquiry goes to the team. If n8n stops halfway through, the follow-up workflow finds that inquiry later and reports it.

### Customers don't get the same message twice

A message that arrives twice is saved once, and a double click on "approve" sends one reply. If sending times out, it isn't retried, because the customer may already have it. The team is asked to check.

### People send several messages in a row

If a second message arrives while the first is still being read, the older result is dropped and the newer one uses the whole conversation.

### The code in n8n is the code that gets tested

The logic lives in `src/` and the texts in `profiles/`. `npm run build` puts both inside the n8n nodes, so I don't edit it in two places.

## What has been tested

| Test | What it covers | Result |
| --- | --- | --- |
| `npm test` | The rules | 18 of 18 pass |
| `scripts/e2e.mjs` | The three workflows in a real n8n with PostgreSQL: repeated messages, double clicks, API failures, failed deliveries, follow-ups | 15 of 15 pass in each language |
| `npm run eval` | How well Claude reads 24 sample messages per language, with typos, mixed units and attempts to trick it | Not run yet |

The end-to-end test uses fixed answers in place of Claude, so it says nothing about how well the model reads. The third test is for that. It calls the paid API.

## What it doesn't do yet

- Connect to WhatsApp by itself. It receives and sends plain JSON, so it needs a WhatsApp provider in between.
- Read photos or voice notes.
- Answer questions about materials. Whoever approves the draft has to add that.
- Record who approved each message. The team shares one login.

## Run it

You need Docker, Node 22 or later, and a Claude API key.

1. Copy `.env.example` to `.env`, fill in both values and run `docker compose up -d`.
2. Open http://localhost:5678 and create your n8n user.
3. Import the workflows (use `/workflows/es` for Spanish):

   ```bash
   docker compose exec n8n n8n import:workflow --separate --input=/workflows/en
   ```

4. Create these credentials in n8n and select them in the nodes that ask for them:

   | Credential | Type | Value |
   | --- | --- | --- |
   | Inquiry webhook secret | Header Auth | `x-webhook-secret` and a secret of your own |
   | Claude API key | Header Auth | `x-api-key` and your key |
   | Channel gateway token | Header Auth | The header your WhatsApp or email provider expects |
   | Approval page login | Basic Auth | User and password for the team |
   | Inquiries database | Postgres | Host `db`, database and user `inquiries`, your `DB_PASSWORD`, SSL disabled |

5. In the **Settings** node of each workflow, set the address that notifies the team and the one that sends messages.
6. Publish the three workflows and send a test message:

   ```bash
   curl -X POST http://localhost:5678/webhook/inquiry \
     -H "Content-Type: application/json" -H "x-webhook-secret: YOUR_SECRET" \
     -d '{"message_id":"1","channel":"form","contact":"anna@example.com","name":"Anna","text":"Hi, how much is a wardrobe?"}'
   ```

Products, delivery areas, limits and texts are in `profiles/`. After changing them, run `npm run build` and import the workflows again.

Made with n8n, PostgreSQL, JavaScript and Claude by [Juan Urriza](https://juanurriza.com/portfolio).
