---
name: gopigeon
description: >-
  Route AI agents through the gopigeon MCP server to set up form endpoints and
  durable message queues, and to send email from a domain the user has verified.
  Use this skill whenever a user wants to add a contact, feedback, signup, or
  lead-capture form to a site; needs a "form backend" or "form endpoint" without
  running a server; wants form submissions emailed or forwarded to Slack,
  Discord, or a webhook; is building a webhook receiver or an ingest queue for
  an agent workstream; wants an agent to send one email to one person (a booking
  confirmation, a reply to a lead) with a gopigeon grant key; or mentions
  gopigeon by name. It points the agent straight at the tool it actually needs
  (create_endpoint for a form, send_message for an email) instead of getting
  lost in the twenty-one-tool surface, and teaches the two things that cannot be
  undone: the first real form submission, and a sent email. Don't use it for
  building form UI/markup, bulk or campaign email, or as a database to query.
metadata:
  version: "0.7.0"
---

# gopigeon

gopigeon turns a single HTTP POST into a form backend. `create_endpoint` returns
a live URL that accepts form submissions and fans them out to email, Slack,
Discord, or webhooks — no signup, no server, no API key to start.

gopigeon also sends email: `send_message` sends one email to one person, from a
domain the user has verified, with a grant key a person issued (outbound tools
are in the MCP server from 0.7.0).

This skill exists because the MCP exposes **twenty-one tools across three
surfaces** (forms, queues and outbound email), and for the overwhelmingly common
case — "add a contact form" — an agent needs one tool plus, optionally, one
verification probe. The tool descriptions are a menu; this skill is the recipe.
Use it to route straight to the right tool and to verify an integration without
tripping the claim-flow gotcha.

## The one decision: forms, queues or outbound email

Before touching a tool, decide which surface the task wants. This is the most
important call, because it determines whether most of the twenty-one tools are
irrelevant noise.

**Forms** — a human (or a browser form) submits, and a person receives it.
Contact forms, feedback widgets, signup forms, lead capture, "email me when
someone fills this out." This is the overwhelming majority of uses. The front
door is `create_endpoint`; `inspect_endpoint` is the verification helper.

**Queues** — a *program* publishes messages and a *program* consumes them,
durably, one at a time with cursors and acks. Agent job ingestion, a webhook
event stream an agent works through, programmatic pipelines. Uses `create_queue`
/ `publish_to_queue` / `pull_queue` / `ack_queue`.

**Outbound email** — the *agent* writes to a person: a booking confirmation, a
follow-up to a lead, a reply to someone who filled in a form. Uses
`send_message`, and it works only after a person has verified a sending domain
and issued a grant key. See "Outbound email" below.

If the task is a form, ignore the five queue tools and the seven outbound tools
entirely — they are progressive disclosure for later, not part of the basic
path. When in doubt, it is a form: queues and outbound email are the exceptions,
reached for deliberately.

The email a form sends to its recipient when someone submits it is not outbound
email. That is a destination on the form and needs no grant key.

## Forms: the workflow

1. **Create the endpoint.** Call `create_endpoint` with the `recipient` email —
   the address that should receive submissions. No API key required. It returns
   `form_id`, `endpoint_url`, and a `claim_note`. Use the values it returns
   directly; do not reconstruct the URL by hand.

2. **Wire the URL in.** Drop `endpoint_url` into the form. For a plain HTML form
   it is the `action` attribute:

   ```html
   <form action="https://api.gopigeon.dev/f/f_abc123" method="POST">
     <input name="email" type="email" required />
     <textarea name="message" required></textarea>
     <button>Send</button>
   </form>
   ```

   For a JavaScript submit: `fetch(endpoint_url, { method: 'POST', body: new
   FormData(form) })`.

3. **Verify before handing off.** Confirm the wiring with a side-effect-free
   check (see the next section) rather than a real test submission.

4. **Hand off.** Tell the user submissions go to their inbox, and that they will
   receive a one-click claim email on the first real submission.

The endpoint accepts both content types, so use whatever the form naturally
produces:

- `application/json` — any keys. There is **no fixed schema**; every key you send
  is stored and forwarded.
- `application/x-www-form-urlencoded` — what a plain HTML form posts, so a
  no-JavaScript fallback form works without any extra handling.

## The claim flow — and how to verify safely

A new endpoint is **unclaimed**. The recipient becomes its owner by clicking a
one-click link in the email gopigeon sends on the **first non-spam submission**.
That is the entire signup: no account, no password, until a real submission
proves someone wants the endpoint.

The thing to flag to the user: **the first real submission is irreversible.** It
sends a live email and consumes the one-time claim link. So never fire a casual
"does this work?" submission against an endpoint whose recipient is someone else
— that test *becomes* their first real email and claim link.

But you do not have to risk it. gopigeon has two no-side-effect verification
paths (v0.3.0+) — prefer them over a real test submission:

- **`inspect_endpoint`** — a no-auth, no-side-effect probe. Pass a form (`f_*`)
  or queue (`q_*`) ID; it returns `{exists, claimed, active}`, or
  `{exists: false}` if the ID is unknown (a valid answer, not an error). It is
  marked read-only and idempotent. Call it before any real submission to confirm
  the endpoint exists and whether the claim slot is still open.
- **`dry_run: true`** — a parameter on `create_endpoint` (and `publish_to_queue`
  for queues). The backend runs the full guard cascade (CORS, rate-limit,
  honeypot, quota check) and returns a routing preview only — it creates nothing
  and sends nothing: no endpoint, no email, no claim event, no quota counter.
  Use it to confirm the recipient and routing are right before committing to a
  live endpoint.

So the recommended verification flow for a form integration: optionally preview
with `dry_run: true` on `create_endpoint`, create the endpoint for real, then
call `inspect_endpoint` to confirm it exists and the claim slot is still open —
and only then let the first real submission through. Still tell the user the
first submission triggers the claim email so it is not a surprise, but you no
longer need to fire a blind test submission to check.

## Reading submissions back

`get_submissions` and `list_endpoints` let an agent read submission data
programmatically, but they require `GOPIGEON_API_KEY` to be set in the MCP
config. Without that key, only `create_endpoint`, `inspect_endpoint`, and
`create_queue` work — that is expected behavior, not an error. If the user wants
programmatic read access, point them at generating a key (`POST /api/keys` from
the dashboard) and setting `GOPIGEON_API_KEY` in their MCP config.

## Queues — only when the task is genuinely program-to-program

If, and only if, the task is programmatic message passing, the queue surface
applies: `create_queue` returns a `queue_api_key` **once** (store it as
`GOPIGEON_QUEUE_API_KEY`), then `publish_to_queue` appends a message,
`pull_queue` reads with a cursor, and `ack_queue` advances that cursor after the
consumer has processed the messages. `publish_to_queue` also accepts
`dry_run: true` for a side-effect-free routing preview. `subscribe_form_to_queue`
is the bridge between the surfaces — it mirrors a form's submissions into a
queue, which is the natural upgrade when a form outgrows plain email relay.

This skill deliberately does not detail the queue protocol — see the MCP
`README.md` for the full publish/pull/ack worked example. The point here is only:
do not reach for queues on a plain form task.

## Outbound email — when the agent itself writes to a person

`send_message` sends one email to one recipient from a domain the user has
verified. It is for single, expected messages: a confirmation, a reminder, a
reply. It is not a bulk or campaign tool (no lists, no broadcasts, no
scheduling), it has no attachments, and email is the only channel.

Terms, used the same way in the tools and the docs:

- **Sender** — a domain the user has verified for sending.
- **Grant** — one agent's permission to send: which senders, which scopes, a
  send mode, daily caps and an expiry. A person can revoke it at any time.
- **Grant key** — the secret for a grant (`gk_...`), shown once. It goes in
  `GOPIGEON_GRANT_KEY`. `GOPIGEON_API_KEY` does not work for the outbound tools.
- **Approval** — a person's decision to let a waiting message go out.
- **Dry run** — `dry_run: true` on `send_message`: every check runs and the
  email is rendered, but nothing is stored and nothing is sent.

### What a person has to do first

No tool can do these, by design; they are the person's control over what the
agent may send. If `GOPIGEON_GRANT_KEY` is not set, say so and point the user at
https://gopigeon.dev/dashboard/outbound:

1. Add a sender (a domain) and publish the three DKIM CNAME records it shows.
2. Issue a grant for this agent and put its key in the MCP config as
   `GOPIGEON_GRANT_KEY`.
3. Write any templates the agent should use.

Approving or rejecting a waiting message, revoking a grant, pausing sending and
lifting a suppression are also done by the person, in the dashboard.

### Helping with the DNS records

You can help with step 1 if the domain's DNS is on Cloudflare and you have the
Cloudflare MCP server or plugin. The dashboard shows a block titled "Hand this
to your coding agent" on a pending sender, with that sender's exact records; ask
the user to paste it. Then:

- Create each CNAME exactly as written. Names are full names, not relative to
  the zone.
- Set each record to **DNS only (proxy off)**. A proxied record does not resolve
  to the DKIM value and the sender never verifies.
- If a record with the same name already exists, tell the user instead of
  replacing it. Do not change any other record.
- Confirm each one resolves (`dig +short CNAME <name>`).
- Then tell the user to press **Check again** on the Senders page. You cannot do
  that step: the check route needs their dashboard session, and a grant key is
  refused. gopigeon also checks again by itself about every five minutes.

Without the Cloudflare tools, or with DNS at another provider, the user adds the
records by hand from the table the dashboard shows.

### The workflow

1. **`list_templates`** to see what exists and which variables each template
   needs. Prefer a template over free text.
2. **`send_message` with `dry_run: true`.** Read the decision: `would_send`,
   `would_wait_for_approval` or `blocked` (with a reason), and the rendered
   From, To and subject.
3. **`send_message` for real, with an `idempotency_key`** — a value of your own
   that is unique to this one intended email. If the call times out, repeat it
   with the same key and the same arguments; nothing is sent twice. Without a
   key, a retry sends a second email.
4. **`get_message`** to follow it.

**A sent email cannot be recalled.** Send only what the user asked for, to the
person they named.

### Reading the result

- `queued` — it will be sent. `sent` means the mail provider accepted it;
  `delivered` means the recipient's mail server did.
- `pending_approval` — stored, waiting for a person to approve it in the
  dashboard. This is the normal result under the default send mode
  (`approval`), and for free text or a marketing template under
  `template_direct`. It is not a failure: tell the user it is waiting, and do
  not send it again.
- `blocked` — stored but not sent. Reason `paused` (the person paused sending),
  `cap_reached` (a daily cap; wait or ask the person to raise it, do not retry
  in a loop) or `invalid_recipient` (the address bounced or complained before
  and is suppressed).
- `failed` — not delivered; `reason` says why: `bounced`, `bounced_temporary`,
  `provider_rejected`, `provider_error`, `provider_unavailable`,
  `send_unconfirmed`, `sender_unverified` or `content_unreadable`. Do not resend a `send_unconfirmed` message
  without asking: it may have gone out.
- `canceled` — a person rejected it (`rejected`), the grant was revoked
  (`grant_revoked`) or sending was paused before it went out (`paused`).
- A refusal with reason `not_granted` means the key is unknown, revoked or
  expired, lacks the scope, or does not list that sender. Only the person can
  fix that. `sender_unverified` means the domain is not verified yet.
- `missing_variable` names the template variables you left out.

Use `upsert_contact` to record a person's name, your own reference for them, or
their consent; `get_thread` to see what has already been sent to a contact
before writing again. gopigeon records consent but does not check it before a
send, so whether to write to someone is still the user's decision.

## When this applies

**Use this skill when** the user wants to: add a contact, feedback, signup, or
lead-capture form to a site; needs a "form endpoint" or "form backend" without
running a server; wants form submissions sent to email, Slack, Discord, or a
webhook; is wiring a webhook receiver or an ingest queue for an agent
workstream; wants the agent to send a single email to a person from the user's
own verified domain; or names gopigeon directly.

**Skip it when** the user wants: a form *UI* component or markup library — this
skill is about the backend, not styling or HTML scaffolding; bulk, newsletter or
campaign email, attachments, or receiving and parsing replies — gopigeon sends
one email to one recipient per call and nothing more; email from a domain the
user has not verified in gopigeon; or a database — gopigeon stores and forwards
submissions, it is not a datastore you query.

## Tool reference

Twenty-one tools: nine for forms, five for queues, seven for outbound email.

Forms surface:

- `create_endpoint` — no auth. **Start here for any form task.** Accepts
  `dry_run: true` for a side-effect-free routing preview.
- `inspect_endpoint` — no auth, no side effects. Probes `{exists, claimed,
  active}` for an `f_*` or `q_*` ID. Use it before consuming the claim event.
- `get_submissions` — read submissions for an endpoint you own. Needs
  `GOPIGEON_API_KEY`.
- `list_endpoints` — list endpoints you own. Needs `GOPIGEON_API_KEY`.
- `update_endpoint` — change an endpoint you own. Needs `GOPIGEON_API_KEY`.
- `add_destination`, `list_destinations`, `update_destination`,
  `remove_destination` — manage where an endpoint you own forwards its
  submissions. Need `GOPIGEON_API_KEY`.

Queue surface (programmatic ingestion only):

- `create_queue` — no auth needed. Returns `queue_api_key` once. With
  `GOPIGEON_API_KEY` set the queue is owned by the account, which
  `subscribe_form_to_queue` requires.
- `publish_to_queue` — append a message. Accepts `dry_run: true`. Needs
  `GOPIGEON_QUEUE_API_KEY`.
- `pull_queue` — read messages. Without a cursor it resumes after the last
  ack. Needs `GOPIGEON_QUEUE_API_KEY`.
- `ack_queue` — advance the cursor. Needs `GOPIGEON_QUEUE_API_KEY`.
- `subscribe_form_to_queue` — mirror a form's submissions into a queue. Needs
  `GOPIGEON_API_KEY` (it mutates the form side).

Outbound email surface (all need `GOPIGEON_GRANT_KEY`; from MCP server 0.7.0):

- `send_message` — send one email, or check one with `dry_run: true`. Takes
  `to` or `contact_id`, then `template` with `variables`, or `subject` with
  `text` and/or `html`. Pass an `idempotency_key` on every real send.
- `get_message` — one message: status, reason, content and event history. Use
  it after `send_message`.
- `list_messages` — messages newest first, filtered by `status`. Use it to find
  what is waiting for approval or what failed.
- `get_thread` — the messages sent to one contact. Use it before writing to
  someone again.
- `upsert_contact` — find a contact by `email` or `external_ref`, then create or
  update it. Use it to record a name or consent.
- `list_templates` — the templates and the variables each needs. Use it before
  the first send.
- `get_template` — one template by name or id.

There is deliberately no tool to issue or revoke a grant, verify a sender, write
a template, or approve or reject a message.
