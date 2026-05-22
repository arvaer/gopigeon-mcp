import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  client,
  hasApiKey,
  hasQueueApiKey,
  GopigeonError,
  type CreateOwnedFormBody,
  type DestinationSpec,
} from "./client.js";

const API_KEY_MISSING_MSG =
  "GOPIGEON_API_KEY is not set. Generate one at https://gopigeon.dev/docs/curl.html and pass it as the GOPIGEON_API_KEY environment variable in your MCP config.";

const QUEUE_KEY_MISSING_MSG =
  "GOPIGEON_QUEUE_API_KEY is not set. Create a queue with the create_queue tool first to receive a queue_api_key (shown ONCE), then set it as the GOPIGEON_QUEUE_API_KEY environment variable in your MCP config.";

export function registerAllTools(server: McpServer): void {
  // -------- create_endpoint (branches on hasApiKey — Phase 19 OWN-01) --------
  //
  // Two modes:
  //   ANONYMOUS (GOPIGEON_API_KEY unset) → POST /new (v1.3 byte-identical).
  //   OWNED     (GOPIGEON_API_KEY set)   → POST /api/forms (v1.4 owned-create).
  //
  // The owned path produces a normal claimed form (user_id set, no claim
  // machinery, no 30-day TTL, no 50-submission trial cap) optionally wired
  // with destinations at creation time. The anonymous path is unchanged from
  // v1.3 to preserve OWN-05's routing-side invariant.
  server.registerTool(
    "create_endpoint",
    {
      title: "Create a Gopigeon endpoint",
      description:
        "Create a Gopigeon endpoint. Two modes based on whether GOPIGEON_API_KEY is set in the MCP environment.\n\n" +
        "ANONYMOUS mode (GOPIGEON_API_KEY UNSET) — calls POST /new. Creates an unclaimed endpoint; recipient becomes the claim-token holder on first real submission via a one-click magic-link email. Lifecycle: 50-submission lifetime trial cap, 30-day no-activity TTL, single managed-email destination only. No account required. Backwards-compatible with v1.3 behavior.\n\n" +
        "OWNED mode (GOPIGEON_API_KEY SET) — calls POST /api/forms with Bearer auth. Creates a normal claimed endpoint (user_id set, no claim email, no trial cap, no TTL), optionally with one or more destinations wired at creation time via the `destinations` array (typed: email/managed-email/slack/discord/webhook) OR via the `recipient` shorthand (creates one managed-email destination). Free-tier endpoints have a 50 submissions/month cap; over-quota submissions hard-block with HTTP 402 and auto-enqueue for replay on Pro upgrade (PRICE-04 shape preserved at the lower threshold). Pro tier 10,000 submissions/month. Free tier allows only email + managed-email destinations; slack/discord/webhook require Pro.\n\n" +
        "Use the `name`, `allowed_origins`, and `redirect_url` fields on the owned path to configure the endpoint inline (skipped on anonymous; auto-named there).\n\n" +
        "Failure modes: 400 on missing name (owned path), 400 on both `recipient` and `destinations` supplied (owned path), 403 on free-tier user requesting slack/discord/webhook, 403 on plan form-count limit reached, 401 on invalid API key (owned path), 429 on per-IP rate-limit (anonymous path; 10 creations/hour).\n\n" +
        "Idempotency: create_endpoint is NOT idempotent — repeated calls create distinct endpoints. Use list_endpoints to discover existing owned endpoints, or inspect_endpoint to probe by ID before creating.\n\n" +
        "Sibling tools: update_endpoint (Phase 21 — modify name/redirect_url/allowed_origins/is_active on an owned endpoint), add_destination/list_destinations/remove_destination (Phase 20 — manage destinations after creation).",
      inputSchema: {
        recipient: z
          .string()
          .email()
          .optional()
          .describe(
            "Email address that will receive form submissions. On the ANONYMOUS path (GOPIGEON_API_KEY unset), this is required and becomes the claim-token holder. On the OWNED path (GOPIGEON_API_KEY set), this is a shorthand that wires ONE managed-email destination; either supply this OR `destinations`, not both. Mutually exclusive with `destinations` on the owned path (backend returns 400 if both supplied).",
          ),
        name: z
          .string()
          .optional()
          .describe(
            "Display name for the endpoint (shown in dashboard + list_endpoints). OWNED path only — ignored on the anonymous path which auto-names. If omitted on the owned path, defaults to 'Owned endpoint for <recipient>' or 'Owned endpoint (multi-destination)' when destinations[] is used.",
          ),
        destinations: z
          .array(
            z
              .object({
                type: z.enum([
                  "email",
                  "managed-email",
                  "slack",
                  "discord",
                  "webhook",
                ]),
              })
              .passthrough(),
          )
          .optional()
          .describe(
            "OWNED path only. Typed array of destination specs — each entry has `type` (email/managed-email/slack/discord/webhook) plus type-specific config keys at the same level (e.g. {type:'webhook', url:'https://...', method:'POST'}). Free-tier plans only accept `email` and `managed-email` types; slack/discord/webhook require Pro. Mutually exclusive with `recipient` shorthand. Anonymous path (no API key) does not accept this field — supply `recipient` instead.",
          ),
        allowed_origins: z
          .string()
          .optional()
          .describe(
            "CORS allowlist on the new form. OWNED path only. Default '*'. Comma-separated for multiple origins.",
          ),
        redirect_url: z
          .string()
          .optional()
          .describe(
            "Where the browser is redirected after a successful submission (303). OWNED path only. Empty string by default (no redirect; JSON response returned).",
          ),
        dry_run: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Forwards ?dry_run=1 to the backend for forward-compat. NOTE: NEITHER the anonymous POST /new nor the owned POST /api/forms currently honor dry-run for endpoint CREATION — a real endpoint is created regardless of this flag. To preview submission wiring without consuming the claim event (anonymous) or a quota slot (owned), call create_endpoint normally, then submit with ?dry_run=1 (POST /f/:id?dry_run=1) against the returned form_id; that DOES preview without side effects.",
          ),
      },
      annotations: {
        // create_endpoint mutates state — repeated calls create distinct endpoints.
        idempotentHint: false,
        // No readOnlyHint — create_endpoint is not a read.
      },
    },
    async ({
      recipient,
      name,
      destinations,
      allowed_origins,
      redirect_url,
      dry_run,
    }) => {
      // OWNED mode — GOPIGEON_API_KEY set: route to authenticated create.
      if (hasApiKey()) {
        // Auto-derive name when omitted (DX parity with anonymous auto-naming).
        const derivedName =
          name ??
          (recipient
            ? `Owned endpoint for ${recipient}`
            : "Owned endpoint (multi-destination)");
        try {
          const body: CreateOwnedFormBody = {
            name: derivedName,
            ...(recipient ? { recipient } : {}),
            ...(destinations
              ? { destinations: destinations as DestinationSpec[] }
              : {}),
            ...(allowed_origins ? { allowed_origins } : {}),
            ...(redirect_url ? { redirect_url } : {}),
          };
          const result = await client.postOwnedForm(body);
          const formId = result.form.id;
          const destCount = result.destinations.length;
          return {
            content: [
              {
                type: "text",
                text:
                  `Created owned endpoint ${formId} (${destCount} destination${destCount === 1 ? "" : "s"} wired).\n` +
                  `Submit to: https://api.gopigeon.dev/f/${formId}\n` +
                  `Free tier: 50 submissions/month. Over-quota → 402 + auto-enqueue + drain on Pro upgrade.`,
              },
            ],
            structuredContent: result,
          };
        } catch (err) {
          const msg = err instanceof GopigeonError ? err.message : String(err);
          return {
            content: [{ type: "text", text: `Error: ${msg}` }],
            isError: true,
          };
        }
      }

      // ANONYMOUS mode — fall through to existing POST /new path (UNCHANGED
      // behavior preserves OWN-05's routing-side invariant).
      if (!recipient) {
        return {
          content: [
            {
              type: "text",
              text:
                "Error: recipient is required when GOPIGEON_API_KEY is not set. " +
                "Either set GOPIGEON_API_KEY in your MCP env for owned mode, " +
                "or supply `recipient` for anonymous mode.",
            },
          ],
          isError: true,
        };
      }
      try {
        const result = await client.postNew(recipient, { dryRun: dry_run });
        if (dry_run) {
          return {
            content: [
              {
                type: "text",
                text: `[dry-run flag set] Created endpoint for ${recipient} — NOTE: POST /new does not currently honor dry-run; a real endpoint was created. Use the returned form_id and submit with ?dry_run=1 (POST /f/{form_id}?dry_run=1) to verify submission wiring without consuming the claim event. See \`structuredContent.dry_run\` for machine-readable signal.`,
              },
            ],
            // Wrap with dry_run: true so agents can detect the preview context
            // and cannot mistake the ephemeral form_id for a real endpoint.
            structuredContent: { dry_run: true, preview: result },
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `Created endpoint ${result.form_id}\nSubmit to: ${result.endpoint_url}\n\n${result.claim_note}`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- list_endpoints (API key required) --------
  server.registerTool(
    "list_endpoints",
    {
      title: "List your Gopigeon endpoints",
      description:
        "Lists all endpoints owned by the authenticated user. Requires GOPIGEON_API_KEY to be set.",
      inputSchema: {},
    },
    async () => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.listForms();
        const summary = result.forms
          .map((f) => `  ${f.id} — ${f.name} (${f.submission_count ?? 0} submissions)`)
          .join("\n");
        return {
          content: [
            {
              type: "text",
              text:
                result.forms.length === 0
                  ? "No endpoints yet."
                  : `Your endpoints:\n${summary}`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- get_submissions (API key required) --------
  server.registerTool(
    "get_submissions",
    {
      title: "Get submissions for an endpoint",
      description:
        "Lists submissions for an endpoint you own. Supports pagination. Requires GOPIGEON_API_KEY.",
      inputSchema: {
        form_id: z
          .string()
          .describe("The endpoint's form_id (e.g. f_abc123def456xyz0)"),
        page: z.number().int().positive().optional().describe("Page number (default 1)"),
        per_page: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe("Items per page (default 20, max 100)"),
      },
    },
    async ({ form_id, page, per_page }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.getSubmissions(form_id, page, per_page);
        return {
          content: [
            {
              type: "text",
              text: `Page ${result.pagination.page}/${result.pagination.total_pages} · ${result.submissions.length} of ${result.pagination.total} submissions`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // ==========================================================================
  // Phase 1 plan 01e — durable-queue MCP tools (DISC-06).
  //
  // Tool descriptions are LLM-grokkable: each starts with a verb, names the
  // workflow context, and notes which env var is required so Claude Code
  // surfaces the right setup hint without extra prompting.
  // ==========================================================================

  // -------- create_queue (no auth — anonymous, matches /q/create) ---------
  server.registerTool(
    "create_queue",
    {
      title: "Create a Gopigeon durable queue",
      description:
        "Create a new durable queue and capture {queue_id, queue_api_key}. " +
        "queue_api_key is shown ONCE — store it as GOPIGEON_QUEUE_API_KEY for " +
        "subsequent publish/pull/ack calls. Anonymous; no auth required. " +
        "Use this when you want a long-lived inbox addressable by URL " +
        "(webhooks, agent ingest, anything-not-a-form). " +
        "Quota: Free tier: 100 messages/month per user across all queues. " +
        "On exceed, returns 402 with auto_enqueued: true; messages persist " +
        "and drain on upgrade to Pro.",
      inputSchema: {
        consumers: z
          .array(z.string())
          .min(1)
          .describe(
            "Consumer IDs that will pull from this queue (each maintains an " +
              "independent cursor). At least one required, e.g. [\"me\"].",
          ),
        allowed_origins: z
          .string()
          .optional()
          .describe(
            "CORS allowlist. Default \"*\". Comma-separated for multiple origins.",
          ),
        ttl_days: z
          .number()
          .optional()
          .describe("Per-message TTL in days. Default 30."),
        depth_cap: z
          .number()
          .optional()
          .describe(
            "Max messages per consumer queue (drop-head when exceeded). Default 100000.",
          ),
        max_msg_bytes: z
          .number()
          .optional()
          .describe(
            "Max single message size in bytes. Default 262144 (256KB).",
          ),
        dlq_nack_threshold: z
          .number()
          .optional()
          .describe("After N nacks, message routes to DLQ. Default 10."),
      },
    },
    async ({
      consumers,
      allowed_origins,
      ttl_days,
      depth_cap,
      max_msg_bytes,
      dlq_nack_threshold,
    }) => {
      try {
        const result = await client.createQueue(consumers, {
          allowed_origins,
          ttl_days,
          depth_cap,
          max_msg_bytes,
          dlq_nack_threshold,
        });
        return {
          content: [
            {
              type: "text",
              text:
                `Queue created: ${result.queue_id}\n` +
                `Queue API key (capture NOW — shown ONCE): ${result.queue_api_key}\n` +
                `Publish: ${result.publish_url}\n` +
                `Pull: ${result.pull_url}\n` +
                `Set GOPIGEON_QUEUE_API_KEY=${result.queue_api_key} in your MCP env to publish/pull/ack.`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- publish_to_queue (queue API key required) --------
  server.registerTool(
    "publish_to_queue",
    {
      title: "Publish a message to a Gopigeon queue",
      description:
        "Append a JSON payload to a queue. Returns {seq, id} — seq is the " +
        "cursor position the consumer will pull at. Requires " +
        "GOPIGEON_QUEUE_API_KEY (set from the value returned by create_queue). " +
        "Optional idempotency_key dedupes within 24h per IETF draft-07. " +
        "Quota: Free tier: 100 messages/month per user across all queues. " +
        "On exceed, returns 402 with auto_enqueued: true; messages persist " +
        "and drain on upgrade to Pro.\n\n" +
        "Tip: agents can verify wiring without consuming the queue quota by submitting with `?dry_run=1` " +
        "(returns routing preview, sends nothing) or by calling `GET /q/{queue_id}/status` to check claim state. " +
        "Pass `dry_run: true` as a parameter to trigger the preview directly from the MCP tool (v0.3.0+).",
      inputSchema: {
        queue_id: z
          .string()
          .describe("Queue ID (q_<hex>) returned by create_queue."),
        payload: z.unknown().describe("Arbitrary JSON to enqueue."),
        idempotency_key: z
          .string()
          .optional()
          .describe(
            "Optional Idempotency-Key per IETF draft-07; same key + same " +
              "body within 24h returns the cached response (X-Idempotency-Replayed: " +
              "true). Same key + different body returns 422.",
          ),
        dry_run: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Optional dry-run flag (v1.3 MCP-02). When true, appends `?dry_run=1` to the request — backend runs the full guard cascade (Bearer auth, body-size guard, read-only quota preview) and returns a routing preview only: sends nothing, no AMQP publish, no quota counter increment, no idempotency cache write. Use this to verify queue wiring before sending real messages or to validate Idempotency-Key headers without consuming a quota slot.",
          ),
      },
    },
    async ({ queue_id, payload, idempotency_key, dry_run }) => {
      if (!hasQueueApiKey()) {
        return {
          content: [{ type: "text", text: QUEUE_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.publishToQueue(
          queue_id,
          payload,
          idempotency_key,
          { dryRun: dry_run },
        );
        if (dry_run) {
          return {
            content: [
              {
                type: "text",
                text: `[dry-run] Would publish to queue ${queue_id} — preview only, no quota consumed. See \`structuredContent.dry_run\` for machine-readable signal.`,
              },
            ],
            // Wrap with dry_run: true so agents can detect the preview context.
            structuredContent: { dry_run: true, preview: result },
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `Published seq=${result.seq} id=${result.id}`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- pull_queue (queue API key required) --------
  server.registerTool(
    "pull_queue",
    {
      title: "Pull messages from a Gopigeon queue",
      description:
        "Read up to N messages with seq > cursor for a given consumer_id. " +
        "Returns {messages, next_cursor, has_more, next_url}. Cursor is NOT " +
        "advanced on pull — call ack_queue after processing. Requires " +
        "GOPIGEON_QUEUE_API_KEY.",
      inputSchema: {
        queue_id: z
          .string()
          .describe("Queue ID (q_<hex>) returned by create_queue."),
        consumer_id: z
          .string()
          .describe(
            "Consumer ID registered for this queue (e.g. \"me\" or \"pidge\").",
          ),
        cursor: z
          .number()
          .optional()
          .describe(
            "Highest seq already acked. Default 0 (start from beginning).",
          ),
        limit: z
          .number()
          .optional()
          .describe("Max messages to pull. Default 10, hard cap 100."),
      },
    },
    async ({ queue_id, consumer_id, cursor, limit }) => {
      if (!hasQueueApiKey()) {
        return {
          content: [{ type: "text", text: QUEUE_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.pullQueue(
          queue_id,
          consumer_id,
          cursor ?? 0,
          limit ?? 10,
        );
        return {
          content: [
            {
              type: "text",
              text: `Pulled ${result.messages.length} messages. next_cursor=${result.next_cursor} has_more=${result.has_more}`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- ack_queue (queue API key required) --------
  server.registerTool(
    "ack_queue",
    {
      title: "Idempotently advance a consumer's cursor",
      description:
        "Mark messages up to and including cursor M as processed. UPSERT MAX " +
        "semantics — re-acking with a lower cursor is a no-op. Returns the " +
        "stored cursor. Requires GOPIGEON_QUEUE_API_KEY.",
      inputSchema: {
        queue_id: z.string().describe("Queue ID (q_<hex>)."),
        consumer_id: z
          .string()
          .describe("Consumer ID registered for this queue."),
        cursor: z
          .number()
          .describe("The cursor (seq) to ack through. Must be ≥ 0."),
      },
    },
    async ({ queue_id, consumer_id, cursor }) => {
      if (!hasQueueApiKey()) {
        return {
          content: [{ type: "text", text: QUEUE_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.ackQueue(queue_id, consumer_id, cursor);
        return {
          content: [
            {
              type: "text",
              text: `Cursor advanced to ${result.cursor} (tags_acked=${result.tags_acked ?? 0})`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- subscribe_form_to_queue (forms API key required — D-Q2) --------
  server.registerTool(
    "subscribe_form_to_queue",
    {
      title: "Mirror form submissions into a queue",
      description:
        "Wire an existing gopigeon form to mirror submissions into a queue " +
        "(D-Q2). Sets forms.queue_id so non-spam submissions to /f/{form_id} " +
        "are also published to the queue. Form-relay fan-out is unchanged. " +
        "Requires GOPIGEON_API_KEY (forms-side auth, not queue-side).",
      inputSchema: {
        form_id: z
          .string()
          .describe("Form ID (f_<hex>) of the form to mirror from."),
        queue_id: z
          .string()
          .describe("Queue ID (q_<hex>) of the queue to mirror into."),
      },
    },
    async ({ form_id, queue_id }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.subscribeFormToQueue(form_id, queue_id);
        return {
          content: [
            {
              type: "text",
              text: `Form ${form_id} now mirrors submissions to queue ${queue_id}.`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- inspect_endpoint (no auth, no-side-effect probe — Phase 18 MCP-03) --------
  //
  // Prefix-dispatches on endpoint_id: f_* → GET /f/:id/status, q_* → GET /q/:id/status.
  // Anonymous (no auth header). Backend 404 maps to {exists: false}, not an error,
  // so agents can treat "not found" as a valid answer.
  //
  // Annotations advertise read-only + idempotent semantics so agent runtimes
  // can safely cache or reorder probe calls.
  server.registerTool(
    "inspect_endpoint",
    {
      title: "Inspect a Gopigeon endpoint (no-side-effect probe)",
      description:
        "No-side-effect probe — check whether a form or queue endpoint exists and is claimed. Use BEFORE consuming the claim event with a real submission. Accepts f_* (form) or q_* (queue) IDs; prefix-dispatches to GET /f/{id}/status or GET /q/{id}/status. Returns {exists, claimed, active} on success, {exists: false} on 404 (not an error — 'not found' is a valid answer). Shares the 60/min/IP rate-limit bucket with ?dry_run=1 requests.",
      inputSchema: {
        endpoint_id: z
          .string()
          .describe(
            "Endpoint ID — accepts f_* (form) or q_* (queue); prefix-dispatches automatically",
          ),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
    },
    async ({ endpoint_id }) => {
      // Prefix dispatch — invalid prefix returns isError WITHOUT making an HTTP call.
      if (!endpoint_id.startsWith("f_") && !endpoint_id.startsWith("q_")) {
        return {
          content: [
            {
              type: "text",
              text:
                "Error: endpoint_id must start with 'f_' or 'q_'. " +
                `Got: ${endpoint_id}`,
            },
          ],
          isError: true,
        };
      }

      try {
        const result = endpoint_id.startsWith("f_")
          ? await client.inspectFormStatus(endpoint_id)
          : await client.inspectQueueStatus(endpoint_id);

        // 404 path: client already mapped to {exists: false} — surface as a
        // valid answer (NOT isError).
        if (result.exists === false) {
          return {
            content: [
              {
                type: "text",
                text: `Endpoint ${endpoint_id} does not exist.`,
              },
            ],
            structuredContent: result,
          };
        }

        // 200 path: backend returned {exists, claimed, active} — passthrough.
        const claimedStr = result.claimed ? "claimed" : "unclaimed";
        const activeStr = result.active ? "active" : "inactive";
        return {
          content: [
            {
              type: "text",
              text: `Endpoint ${endpoint_id} exists (${claimedStr}, ${activeStr}).`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        // 429, other 4xx/5xx, network errors — surface as isError so agents
        // can back off (per CONTEXT.md dispatch logic for 429).
        const msg = err instanceof GopigeonError ? err.message : String(err);
        const statusHint =
          err instanceof GopigeonError ? ` (${err.status})` : "";
        return {
          content: [
            { type: "text", text: `Error inspecting ${endpoint_id}${statusHint}: ${msg}` },
          ],
          isError: true,
        };
      }
    },
  );
}
