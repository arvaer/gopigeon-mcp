# gopigeon plugin

Anonymous form endpoints, durable message queues and outbound email for AI
agents, packaged as a Claude Code plugin. Installing it gives you two things at once:

- the **gopigeon MCP connector** (`@gopigeon/mcp`) — twenty-one tools: fourteen
  for form endpoints and durable queues, and seven for outbound email
- the **gopigeon skill** — guidance that routes an agent straight to the right
  tool and explains the claim-flow gotcha and how to verify an integration
  without burning the one-shot claim event

## Components

| Component  | What it does                                                              |
| ---------- | ------------------------------------------------------------------------- |
| MCP server | `.mcp.json` runs `npx @gopigeon/mcp@latest` — forms, queues, outbound email |
| Skill      | `skills/gopigeon/SKILL.md` — when and how to use the connector            |

## Setup

The connector works with no configuration — `create_endpoint`, `inspect_endpoint`,
and `create_queue` need no auth. Three optional environment variables unlock the
rest:

- `GOPIGEON_API_KEY` — enables `get_submissions`, `list_endpoints`,
  `update_endpoint`, the four destination tools and `subscribe_form_to_queue`.
  Generate one in the gopigeon dashboard at
  https://gopigeon.dev/dashboard/account (API Keys).
- `GOPIGEON_QUEUE_API_KEY` — enables `publish_to_queue`, `pull_queue`, and
  `ack_queue`. Returned once by `create_queue`.
- `GOPIGEON_GRANT_KEY` — enables the outbound email tools (`send_message`,
  `get_message`, `list_messages`, `get_thread`, `upsert_contact`,
  `list_templates`, `get_template`). A grant key (`gk_...`) that a signed-in
  person issues in the gopigeon dashboard under Outbound, Grants; shown once.

Set whichever you need in your shell environment; the plugin's `.mcp.json`
forwards them to the server. Omit all three to run in anonymous mode.

## Usage

The skill triggers on its own when you ask for a contact form, a form endpoint,
a webhook receiver, an ingest queue, or one email to one person — there is
nothing to invoke manually.
Just describe what you want ("add a contact form to my site that emails me") and
the agent will route to `create_endpoint` and wire it up.

See the repository [README](../../README.md) for the full tool reference and the
queue protocol.
