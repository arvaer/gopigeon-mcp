import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  client,
  hasApiKey,
  hasQueueApiKey,
  GopigeonError,
  type CreateOwnedFormBody,
  type DestinationSpec,
  type AddDestinationSpec,
  type DestinationRow,
  type UpdateEndpointPatch,
  type UpdateDestinationPatch,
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
        "OWNED mode (GOPIGEON_API_KEY SET) — calls POST /api/forms with Bearer auth. Creates a normal claimed endpoint (user_id set, no claim email, no trial cap, no TTL), optionally with one or more destinations wired at creation time via the `destinations` array (typed: email/managed-email/slack/discord/webhook) OR via the `recipient` shorthand (creates one managed-email destination). Free-tier endpoints have a 50 submissions/month cap; over-quota submissions hard-block with HTTP 402 and auto-enqueue for replay on Pro upgrade (PRICE-04 shape preserved at the lower threshold). Pro tier 10,000 submissions/month. Free tier allows only email + managed-email destinations; slack/discord/webhook require Pro. Multi-recipient pattern (DEST-06): for multiple email recipients, supply a `destinations` array with one `managed-email` entry per recipient (or call `add_destination` after creation, N times). True CC/BCC mail headers are not modeled in v1.4 — each recipient receives the submission as a primary recipient. Configs containing `cc` or `bcc` keys are rejected with HTTP 400 + a _help line pointing back at the N email destinations pattern.\n\n" +
        "TELEMETRY endpoints (owned path only) — pass `kind: \"telemetry\"` to create a high-volume event endpoint instead of a lead endpoint. Use this for clicks, page views and funnel steps; use the default `kind: \"form\"` for anything a human is waiting to receive. Four differences: (1) METERED ON A SEPARATE COUNTER — telemetry events do NOT consume submissions_per_month and form submissions do NOT consume the telemetry allowance, so a click stream can never starve lead delivery. Free 5,000 events/month, Pro 100,000. (2) ZERO DESTINATIONS, ENFORCED — supplying `recipient` or `destinations` alongside kind=telemetry returns 400, and add_destination against a telemetry endpoint also returns 400. Telemetry never fans out; read it back with get_submissions. (3) NO SPAM SCORING — the _gotcha honeypot is not evaluated and every row is stored is_spam=0 (honeypot fields are still stripped from stored data). (4) SHORT RETENTION, ACTIVELY SWEPT — Free 7 days, Pro 30 days; pull events into your own store if you need them longer. Over quota returns 402 with kind=\"telemetry\" and queued=false / will_replay_on_upgrade=false — NO auto-enqueue, because a telemetry endpoint has no destination to replay to. The kind is FIXED AT CREATION and cannot be changed by update_endpoint.\n\n" +
        "Use the `name`, `allowed_origins`, and `redirect_url` fields on the owned path to configure the endpoint inline (skipped on anonymous; auto-named there).\n\n" +
        "Failure modes: 400 on missing name (owned path), 400 on both `recipient` and `destinations` supplied (owned path), 400 on `kind: \"telemetry\"` combined with `recipient` or `destinations`, 400 on an unrecognized `kind` value, 403 on free-tier user requesting slack/discord/webhook, 403 on plan form-count limit reached, 401 on invalid API key (owned path), 429 on per-IP rate-limit (anonymous path; 10 creations/hour).\n\n" +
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
        kind: z
          .enum(["form", "telemetry"])
          .optional()
          .describe(
            "Endpoint class. OWNED path only (telemetry endpoints are always owned). Default 'form' — an ordinary lead endpoint that fans out to destinations. Use 'telemetry' for high-volume product events (clicks, page views, funnel steps): metered on a separate counter that never touches submissions_per_month, never spam-scored, refuses destinations, and swept on a short retention window (Free 7 days / Pro 30 days). MUST NOT be combined with `recipient` or `destinations` — the backend returns 400. Fixed at creation; update_endpoint cannot change it.",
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
      kind,
      destinations,
      allowed_origins,
      redirect_url,
      dry_run,
    }) => {
      // OWNED mode — GOPIGEON_API_KEY set: route to authenticated create.
      if (hasApiKey()) {
        const isTelemetry = kind === "telemetry";
        // Auto-derive name when omitted (DX parity with anonymous auto-naming).
        // Telemetry endpoints have no recipient to name themselves after.
        const derivedName =
          name ??
          (isTelemetry
            ? "Telemetry endpoint"
            : recipient
              ? `Owned endpoint for ${recipient}`
              : "Owned endpoint (multi-destination)");
        try {
          const body: CreateOwnedFormBody = {
            name: derivedName,
            ...(kind ? { kind } : {}),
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
                text: isTelemetry
                  ? `Created telemetry endpoint ${formId}.\n` +
                    `Send events to: https://api.gopigeon.dev/f/${formId}\n` +
                    `Free tier: 5,000 events/month, 7-day retention. Metered separately — this endpoint can never consume your form-submission quota.\n` +
                    `No destinations (enforced); no spam scoring. Read events back with get_submissions.\n` +
                    `Send fire-and-forget with an Idempotency-Key header so browser retries do not inflate counts.`
                  : `Created owned endpoint ${formId} (${destCount} destination${destCount === 1 ? "" : "s"} wired).\n` +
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
        "Lists submissions for an endpoint you own. Requires GOPIGEON_API_KEY. Works for both form endpoints and telemetry endpoints — telemetry is read back through this same tool.\n\n" +
        "Two modes. PAGINATED (default): newest-first, page/per_page. INCREMENTAL: pass `since` (ISO-8601 UTC) to get only rows changed after that instant, oldest-first, plus a `next_since` watermark in the response — store it and pass it back on the next call. Prefer INCREMENTAL for any repeated sync: without it every pull re-walks the entire history, which gets slower forever and is what makes telemetry volume expensive to ingest.\n\n" +
        "The cursor runs over `updated_at`, not `created_at`, so it catches edits to older rows as well as new submissions — a created_at filter would silently miss those.\n\n" +
        "Each row carries `data` (raw JSON string, kept for backwards compatibility) AND `data_parsed` (the same payload already decoded — prefer it, do not re-parse `data`), plus `created_at`/`updated_at` in the database's native format and `created_at_iso`/`updated_at_iso` as ISO-8601 UTC. Parse the _iso fields.",
      inputSchema: {
        form_id: z
          .string()
          .describe("The endpoint's form_id (e.g. f_abc123def456xyz0)"),
        page: z.number().int().positive().optional().describe("Page number (default 1). Ignored when `since` is supplied."),
        per_page: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe("Items per page (default 20, max 100)"),
        since: z
          .string()
          .optional()
          .describe(
            "ISO-8601 UTC timestamp (e.g. 2026-08-02T18:43:00Z). Switches to incremental mode: returns only rows whose updated_at is newer, oldest-first, plus `next_since` for the following call. Must be UTC — a non-UTC offset returns 400. Pass back the `next_since` you were given rather than computing a timestamp yourself.",
          ),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ form_id, page, per_page, since }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.getSubmissions(form_id, page, per_page, since);
        // Under `since` the page/total_pages framing is misleading — the caller
        // is walking a watermark, not paging. Surface next_since instead so the
        // agent knows what to pass back.
        const summary = since
          ? `${result.submissions.length} submission(s) changed since ${since}` +
            (result.next_since
              ? ` · pass since=${result.next_since} on the next call`
              : "")
          : `Page ${result.pagination.page}/${result.pagination.total_pages} · ${result.submissions.length} of ${result.pagination.total} submissions`;
        return {
          content: [{ type: "text", text: summary }],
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
  // v1.4 Phase 20 Tier-2a — Destinations CRUD MCP tools (DEST-02 / DEST-03 / DEST-04).
  //
  // Three new tools wrap the now-API-key-reachable destinations CRUD surface:
  //   - add_destination    (POST /api/forms/:id/destinations,    DEST-02)
  //   - list_destinations  (GET  /api/forms/:id/destinations,    DEST-03)
  //   - remove_destination (DELETE /api/forms/:id/destinations/:dest_id, DEST-04)
  //
  // All three are OWNED-mode only — they require GOPIGEON_API_KEY to be set
  // and the endpoint_id must belong to the authenticated user (cross-user
  // requests return 404, no enumeration). The backend redacts secret-bearing
  // fields (webhook `secret` — the actual key the adapter sends as
  // X-Webhook-Secret; slack/discord `webhook_url`; email-adapter `api_key`/
  // `smtp_pass`/`smtp_user`; nested `Authorization` in webhook `headers`;
  // any enc:v1: cleartext-leak — see DEST-03) in the GET / POST responses;
  // agents must store secrets at create-time if they need them later.
  //
  // Multi-recipient email shape (DEST-06): N email destinations, one per
  // recipient. CC/BCC headers are NOT modeled in v1.4; the backend validator
  // rejects configs containing `cc`/`bcc` keys with 400 + a _help line
  // pointing at this pattern.
  // ==========================================================================

  // -------- add_destination (API key required; not idempotent) --------
  server.registerTool(
    "add_destination",
    {
      title: "Add a destination to a Gopigeon endpoint",
      description:
        "Add a destination (email / managed-email / slack / discord / webhook) to an OWNED endpoint. " +
        "Requires GOPIGEON_API_KEY — OWNED mode only; cross-user calls return 404 (no enumeration). " +
        "Each destination is a separate fan-out target — submissions to the endpoint deliver to ALL active destinations.\n\n" +
        "Multi-recipient email pattern (DEST-06): call add_destination N times with type='managed-email' and config={to:'<addr>'}, one per recipient — true CC/BCC mail headers are not modeled in v1.4. Each recipient receives the submission as a primary recipient. Configs containing `cc` or `bcc` keys are REJECTED with HTTP 400 + a _help line pointing back at this pattern (silent ignore would be a worse failure mode).\n\n" +
        "Per-destination plan-tier gate: free-tier endpoints allow only `email` and `managed-email`; `slack`, `discord`, and `webhook` require Pro (returns 403 + _help on free).\n\n" +
        "Secret handling: webhook `secret` (sent as `X-Webhook-Secret` HTTP header by the dispatcher — shared-secret bearer pattern, NOT HMAC signature verification) and slack/discord `webhook_url`, plus email-adapter `api_key`/`smtp_pass`/`smtp_user`, are encrypted at rest (HARDEN-04 AES-256-GCM) and REDACTED in the response (`\"<redacted>\"`). Nested `Authorization` headers inside webhook `headers` are also redacted. The dispatcher reads the cleartext to forward the bearer header — store your own copy at create-time if you need it later (after redaction the value is irrecoverable from the API).\n\n" +
        "TELEMETRY endpoints refuse destinations. An endpoint created with `kind: \"telemetry\"` returns 400 here — that endpoint class exists precisely because it can never fan out, and the guard applies after creation as well as at creation. Read telemetry back with get_submissions instead.\n\n" +
        "Failure modes: 401 on missing/invalid API key, 404 on cross-user endpoint_id, 400 on missing `type` or unknown type (`type` must be one of email/managed-email/slack/discord/webhook), 400 on `cc`/`bcc` keys in config, 400 on a telemetry endpoint, 403 on free-tier requesting slack/discord/webhook OR on per-form destinations cap reached.\n\n" +
        "Idempotency: NOT idempotent — repeated calls create distinct destination rows. Use list_destinations to discover existing destinations before adding.",
      inputSchema: {
        endpoint_id: z
          .string()
          .describe(
            "The form_id of the OWNED endpoint to attach the destination to (e.g. `f_abc123def456xyz0`). Must be owned by the authenticated user — cross-user returns 404.",
          ),
        type: z
          .enum(["email", "managed-email", "slack", "discord", "webhook"])
          .describe(
            "Destination type. Free-tier endpoints accept only `email` and `managed-email`; slack/discord/webhook require Pro (returns 403 on free).",
          ),
        config: z
          .record(z.string(), z.unknown())
          .describe(
            "Type-specific config object. Examples: managed-email → {to: 'user@example.com', subject?: '...'}; webhook → {url: 'https://...', secret?: 'sk_...' (sent as X-Webhook-Secret header by the dispatcher; bearer pattern, not HMAC), method?: 'POST', headers?: {...} (Authorization values are redacted in responses)}; slack → {webhook_url: 'https://hooks.slack.com/...'}; discord → {webhook_url: 'https://discord.com/api/webhooks/...'}; email → {api_key: 'resend_...' OR smtp_user/smtp_pass: '...', from: '...', to: '...'} (all secret-bearing fields are redacted in responses). CC/BCC keys are REJECTED — use the N-destinations pattern.",
          ),
      },
      annotations: {
        // add_destination mutates state — each call creates a new destination row.
        idempotentHint: false,
        // No readOnlyHint — add_destination is a write.
      },
    },
    async ({ endpoint_id, type, config }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const spec: AddDestinationSpec = { type, config };
        const result = await client.addDestination(endpoint_id, spec);
        const dest: DestinationRow = result.destination;
        return {
          content: [
            {
              type: "text",
              text:
                `Added destination ${dest.id} (type=${dest.type}) to endpoint ${endpoint_id}.\n` +
                `Config (with secrets redacted): ${dest.config}\n` +
                `The next submission to ${endpoint_id} will fan out to this destination.`,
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

  // -------- list_destinations (API key required; read-only + idempotent) --------
  server.registerTool(
    "list_destinations",
    {
      title: "List destinations on a Gopigeon endpoint",
      description:
        "List the destinations attached to an OWNED endpoint (the fan-out targets that receive every submission). " +
        "Requires GOPIGEON_API_KEY — OWNED mode only; cross-user calls return 404 (no enumeration).\n\n" +
        "Secret redaction (DEST-03): the response masks secret-bearing config fields with the literal string `\"<redacted>\"`. Redacted fields: webhook `secret` (sent as the `X-Webhook-Secret` HTTP header — the real adapter key; the older `signing_secret` alias is also redacted for defense-in-depth/forward-compat), slack/discord `webhook_url`, email-adapter `api_key` (Resend) / `smtp_pass` / `smtp_user`, nested `Authorization` headers inside webhook `headers`, and any value with the `enc:v1:` prefix (defense-in-depth vs HARDEN-04 cleartext-leak regression). The KEY is preserved so consumers know the field exists. Nested config objects are walked recursively. If you need a secret value back, store it yourself at add_destination time — list_destinations is NOT an oracle for secret recovery.\n\n" +
        "Failure modes: 401 on missing/invalid API key, 404 on cross-user endpoint_id. Returns `{destinations: []}` (empty array) when the form exists and is owned but has no destinations yet.\n\n" +
        "Idempotency: yes — list_destinations is read-only and idempotent. Repeated calls return the same data (modulo concurrent add_destination / remove_destination by other clients).",
      inputSchema: {
        endpoint_id: z
          .string()
          .describe(
            "The form_id of the OWNED endpoint to list destinations for (e.g. `f_abc123def456xyz0`). Must be owned by the authenticated user — cross-user returns 404.",
          ),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
    },
    async ({ endpoint_id }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.listDestinations(endpoint_id);
        const count = result.destinations.length;
        const summary = result.destinations
          .map(
            (d: DestinationRow) =>
              `  ${d.id} — type=${d.type} active=${d.is_active}`,
          )
          .join("\n");
        return {
          content: [
            {
              type: "text",
              text:
                count === 0
                  ? `Endpoint ${endpoint_id} has no destinations.`
                  : `Endpoint ${endpoint_id} has ${count} destination${count === 1 ? "" : "s"} (secrets redacted in config):\n${summary}`,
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

  // -------- remove_destination (API key required; effect-idempotent) --------
  server.registerTool(
    "remove_destination",
    {
      title: "Remove a destination from a Gopigeon endpoint",
      description:
        "Remove a destination from an OWNED endpoint. Subsequent submissions will not fan out to the removed destination. " +
        "Requires GOPIGEON_API_KEY — OWNED mode only; cross-user calls return 404 (no enumeration).\n\n" +
        "Delivery semantics: removal takes effect at the NEXT submission — there is no in-flight cancellation (a submission already mid-dispatch when remove_destination is called will still deliver to the destination). For a reversible pause (without losing the destination's config), use the `update_destination` tool with `{is_active: false}` instead of removing — that retains the config and lets you re-enable later with `{is_active: true}`.\n\n" +
        "Failure modes: 401 on missing/invalid API key, 404 on cross-user endpoint_id, 404 on `destination not found` (the destination was already removed, or it never existed under that ID). The 404 path is the canonical \"already-gone\" signal — agents idempotently retrying the call see consistent 404 after the first successful removal.\n\n" +
        "Idempotency: yes. The first call removes the destination. A repeat call finds nothing to remove (the API answers 404 `destination not found`) and this tool reports that as a non-error 'already removed' result with `already_removed: true`, so a retry after a network blip is safe. A wrong destination_id gets the same answer — check list_destinations if unsure. Any other failure (unknown endpoint, auth) is still an error.",
      inputSchema: {
        endpoint_id: z
          .string()
          .describe(
            "The form_id of the OWNED endpoint that holds the destination (e.g. `f_abc123def456xyz0`). Must be owned by the authenticated user — cross-user returns 404.",
          ),
        destination_id: z
          .string()
          .describe(
            "The destination ID to remove (e.g. `dst_abc...`). Discover via list_destinations. 404 if the destination doesn't exist on this endpoint OR is already removed.",
          ),
      },
      annotations: {
        // remove_destination is effect-idempotent — repeated calls converge on
        // "destination gone" (first call: 200, subsequent: 404 already-gone).
        idempotentHint: true,
        // No readOnlyHint — remove_destination mutates state on first call.
      },
    },
    async ({ endpoint_id, destination_id }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.removeDestination(endpoint_id, destination_id);
        return {
          content: [
            {
              type: "text",
              text:
                `Removed destination ${destination_id} from endpoint ${endpoint_id}. ` +
                `Next submission to ${endpoint_id} will not fan out to this destination.`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        // Idempotent retry: the destination is already gone.
        if (
          err instanceof GopigeonError &&
          err.status === 404 &&
          /destination not found/i.test(err.message)
        ) {
          return {
            content: [
              {
                type: "text",
                text:
                  `Destination ${destination_id} is not on endpoint ${endpoint_id}: ` +
                  `already removed, or the ID is wrong. Nothing changed.`,
              },
            ],
            structuredContent: { ok: true, already_removed: true },
          };
        }
        const msg = err instanceof GopigeonError ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // -------- update_destination (API key required; idempotent re-application) --------
  server.registerTool(
    "update_destination",
    {
      title: "Update a destination on a Gopigeon endpoint",
      description:
        "Patch a destination on an OWNED endpoint (edit its type, config, or active state in place — no delete-and-recreate). " +
        "Requires GOPIGEON_API_KEY — OWNED mode only; cross-user calls return 404 (no enumeration). Mutates state.\n\n" +
        "Patch semantics: only the supplied fields are written; omitted fields are preserved verbatim. The three mutable fields are:\n" +
        "  - `type` — destination type (email/managed-email/slack/discord/webhook). Changing type usually means you must also supply a matching `config`.\n" +
        "  - `config` — FULL replacement config object (not a deep-merge). Secret-bearing fields are re-encrypted at rest (HARDEN-04) and REDACTED in the response (DEST-03). `cc`/`bcc` keys are REJECTED with 400 — use the N-destinations pattern (add_destination once per recipient).\n" +
        "  - `is_active` — boolean. `false` pauses fan-out to this destination (the next submission skips it) without losing its config; `true` re-enables. The client converts the boolean to 1/0 for the backend SMALLINT column.\n\n" +
        "Use this instead of remove_destination + add_destination when you want to reconfigure a destination (e.g. rotate a webhook secret, change the managed-email recipient, or pause/resume) while keeping the same destination ID.\n\n" +
        "Failure modes: 401 on missing/invalid API key, 404 on cross-user endpoint_id OR `destination not found`, 400 on `cc`/`bcc` keys in config, 400 client-side on an empty patch (rejected before the network call). Discover destination IDs via list_destinations.\n\n" +
        "Idempotency: YES — re-applying the same patch produces no observable diff. The annotation `idempotentHint: true` reflects this; an agent runtime re-issuing the call after a network blip is safe to retry.",
      inputSchema: {
        endpoint_id: z
          .string()
          .describe(
            "The form_id of the OWNED endpoint that holds the destination (e.g. `f_abc123def456xyz0`). Must be owned by the authenticated user — cross-user returns 404.",
          ),
        destination_id: z
          .string()
          .describe(
            "The destination ID to update (e.g. `dst_abc...`). Discover via list_destinations. 404 if it doesn't exist on this endpoint.",
          ),
        patch: z
          .object({
            type: z
              .enum(["email", "managed-email", "slack", "discord", "webhook"])
              .optional()
              .describe(
                "New destination type. Omit to preserve. When changing type, also supply a matching `config`.",
              ),
            config: z
              .record(z.string(), z.unknown())
              .optional()
              .describe(
                "FULL replacement config object (not a deep-merge). Same shapes as add_destination (managed-email → {to}, webhook → {url, secret?, ...}, slack/discord → {webhook_url}, email → {api_key|smtp_*, from, to}). `cc`/`bcc` keys are rejected. Omit to preserve the existing config.",
              ),
            is_active: z
              .union([z.boolean(), z.number()])
              .optional()
              .describe(
                "New active state. `false`/`0` pauses fan-out to this destination (config retained); `true`/`1` re-enables. Accepts a boolean or the 0/1 number that list_destinations returns, so you can echo a read value straight back. Omit to preserve.",
              ),
          })
          .describe(
            "Patch object — supply at least one of {type, config, is_active}. Empty patch ({}) is rejected client-side. Omitted fields are preserved.",
          ),
      },
      annotations: {
        // update_destination is effect-idempotent — re-applying the same patch
        // produces no observable diff. No readOnlyHint — it mutates state.
        idempotentHint: true,
      },
    },
    async ({ endpoint_id, destination_id, patch }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.updateDestination(
          endpoint_id,
          destination_id,
          patch as UpdateDestinationPatch,
        );
        const dest: DestinationRow = result.destination;
        // Report only fields whose value reached the wire (JSON.stringify drops
        // undefined-valued keys) — mirrors update_endpoint's nonUndefined filter
        // so the success message reflects what actually changed.
        const fields = Object.keys(patch).filter(
          (k) => (patch as Record<string, unknown>)[k] !== undefined,
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Updated destination ${destination_id} on endpoint ${endpoint_id} — fields patched: ${fields.join(", ")}.\n` +
                `Post-update state: type=${dest.type}, is_active=${dest.is_active}.\n` +
                `Config (with secrets redacted): ${dest.config}`,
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
  // v1.4 Phase 21 Tier-2b — update_endpoint MCP tool (UPD-01).
  //
  // Wraps PUT /api/forms/:id (now API-key-reachable + absent-sentinel-aware
  // per Plan 21-01) via client.updateEndpoint (Plan 21-02). Patches any
  // subset of {name, redirect_url, allowed_origins, is_active} on an OWNED
  // endpoint; omitted fields are preserved verbatim.
  //
  // Idempotency contract (UPD-01): re-applying the same patch produces no
  // observable DB diff. SQLite UPDATE with identical column values is a
  // no-op at the page-cache level; the FormRow returned on the second call
  // is byte-identical to the first. Plan 21-05's backend bash test asserts
  // this end-to-end.
  //
  // Why is_active is the load-bearing field: prior to Plan 21-01, the
  // backend's models.lisp:update-form silently dropped `:is-active nil`
  // due to a `(when is-active ...)` truthiness test. Agents calling
  // update_endpoint with {is_active: false} would receive 200 but the
  // endpoint stayed active. Plan 21-01 fixed that with absent-key
  // sentinels and parallel *-present keyword args.
  // ==========================================================================

  // -------- update_endpoint (API key required; idempotent re-application) --------
  server.registerTool(
    "update_endpoint",
    {
      title: "Update a Gopigeon endpoint's settings",
      description:
        "Patch settings on an OWNED endpoint. Requires GOPIGEON_API_KEY — OWNED mode only; cross-user calls return 404 (no enumeration). Mutates state.\n\n" +
        "Patch semantics (UPD-01): only the supplied fields are updated; omitted fields are preserved verbatim. The backend uses absent-key sentinels (Plan 21-01) to distinguish 'client omitted the field' from 'client supplied null/false/empty'. The 4 update-mutable fields are:\n" +
        "  - `name` — display name shown in dashboard + list_endpoints. Empty string renames to ''.\n" +
        "  - `redirect_url` — post-submission 303 target. Empty string clears the redirect (caller sees the JSON response instead).\n" +
        "  - `allowed_origins` — CORS allowlist. '*' or empty string both mean no restriction; comma-separated for multiple origins.\n" +
        "  - `is_active` — boolean. `false` deactivates the endpoint (POST /f/:id starts returning 403); `true` re-enables. Submission acceptance pauses immediately; queued submissions in flight are not cancelled.\n\n" +
        "Failure modes: 401 on missing/invalid API key, 404 on cross-user endpoint_id, 400 client-side on empty patch (the MCP client rejects {} before the network call with the message `updateEndpoint requires at least one field in the patch`). Field-type validation (e.g. is_active must be boolean) is NOT enforced by v1.4 — deferred to v1.5+; supplying a wrong-type value (e.g. is_active: 'yes') stores the raw value into the column.\n\n" +
        "Idempotency: YES — re-applying the same patch produces no observable DB diff. The annotation `idempotentHint: true` reflects this: an agent runtime that re-issues the call after a network blip is safe to retry. Verified by Plan 21-05's backend bash test (snapshot the form row, re-apply patch, assert byte-identical row).\n\n" +
        "Sibling tools: create_endpoint (Phase 19/20 — initial creation; supports `name`/`redirect_url`/`allowed_origins` at create-time), inspect_endpoint (Phase 18 — read-only probe; use this BEFORE update_endpoint to confirm the endpoint exists + is owned), add_destination/list_destinations/remove_destination (Phase 20 — manage destinations; update_endpoint does NOT touch destinations).",
      inputSchema: {
        endpoint_id: z
          .string()
          .describe(
            "The form_id of the OWNED endpoint to update (e.g. `f_abc123def456xyz0`). Must be owned by the authenticated user — cross-user returns 404.",
          ),
        patch: z
          .object({
            name: z.string().optional().describe(
              "New display name. Empty string is allowed (renames to ''). Omit to preserve existing value.",
            ),
            redirect_url: z.string().optional().describe(
              "New post-submission 303 target. Empty string clears the redirect. Omit to preserve existing value.",
            ),
            allowed_origins: z.string().optional().describe(
              "New CORS allowlist. '*' or empty string for no restriction; comma-separated for multiple origins. Omit to preserve existing value.",
            ),
            is_active: z.boolean().optional().describe(
              "New activation state. `false` deactivates (POST /f/:id starts returning 403); `true` re-enables. Omit to preserve existing value.",
            ),
          })
          .describe(
            "Patch object — supply at least one of {name, redirect_url, allowed_origins, is_active}. Empty patch ({}) is rejected client-side by the MCP client with `updateEndpoint requires at least one field in the patch`. Per UPD-01: omitted fields are preserved; supplied fields are written even when null/false/empty.",
          ),
      },
      annotations: {
        // update_endpoint is effect-idempotent — re-applying the same patch
        // produces no observable DB diff (SQLite UPDATE is a no-op for
        // identical column values). UPD-01 contract; verified by Plan 21-05.
        idempotentHint: true,
        // No readOnlyHint — update_endpoint mutates state on the first call.
      },
    },
    async ({ endpoint_id, patch }) => {
      if (!hasApiKey()) {
        return {
          content: [{ type: "text", text: API_KEY_MISSING_MSG }],
          isError: true,
        };
      }
      try {
        const result = await client.updateEndpoint(
          endpoint_id,
          patch as UpdateEndpointPatch,
        );
        // WR-02r (Phase 21 iter-2 review): only report fields whose value was
        // not undefined — matches client.ts:485 nonUndefinedKeys filter so the
        // success message reflects what actually reached the wire. JSON.stringify
        // drops undefined-valued keys before transmission, so reporting raw
        // Object.keys(patch) (e.g. "name, is_active" for {name: undefined,
        // is_active: false}) misleads the agent into thinking `name` changed
        // when only `is_active` was written — risks an infinite retry loop
        // when a follow-up read shows `name` unchanged.
        const fields = Object.keys(patch).filter(
          (k) => (patch as Record<string, unknown>)[k] !== undefined,
        );
        return {
          content: [
            {
              type: "text",
              text:
                `Updated endpoint ${endpoint_id} — fields patched: ${fields.join(", ")}.\n` +
                `Post-update state: name=${result.form.name}, is_active=${result.form.is_active}, ` +
                `redirect_url='${result.form.redirect_url ?? ""}', allowed_origins='${result.form.allowed_origins ?? ""}'.\n` +
                `Per UPD-01: re-applying this same patch is a no-op (idempotent).`,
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
        "subsequent publish/pull/ack calls. No auth required. When " +
        "GOPIGEON_API_KEY is set the queue is created owned by that account, " +
        "which subscribe_form_to_queue requires; without it the queue is anonymous. " +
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
                `Queue created: ${result.queue_id}` +
                (result.owned === true
                  ? " (owned by your account; usable with subscribe_form_to_queue)"
                  : " (anonymous; subscribe_form_to_queue needs a queue created with GOPIGEON_API_KEY set)") +
                "\n" +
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
        "Omit cursor to resume after the last seq this consumer acked; pass 0 to re-read from the start. " +
        "Returns {messages, cursor, next_cursor, has_more, next_url}. Cursor is NOT " +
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
            "Return messages with seq greater than this. Omit to resume after the last acked seq (the usual case); 0 re-reads from the start.",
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
          cursor,
          limit ?? 10,
        );
        return {
          content: [
            {
              type: "text",
              text: `Pulled ${result.messages.length} messages. next_cursor=${result.next_cursor} has_more=${result.has_more === true}`,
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
        "stored cursor. A later pull_queue without a cursor starts after it. " +
        "Requires GOPIGEON_QUEUE_API_KEY.",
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
              text: `Cursor is now ${result.cursor}. pull_queue without a cursor returns messages after it.`,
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
