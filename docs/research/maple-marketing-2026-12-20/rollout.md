# Maple marketing rollout

Prepared 20 December 2026. These are release notes for the team, proposed campaign copy and a measurement plan. No outreach or experiment has run.

## Publication checks

| Material                                                                                                     | Suggested owner                | Evidence to check before publication                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Cloud rates](../../../apps/landing/src/lib/maple-bill.ts)                                                   | Billing                        | Compare the production Startup plan and trial against the repository fallback. Check storage blocks, product event rounding, trial refusal, optional features and sample invoices. Recheck on every plan change.                                 |
| [Migration brief](../../../apps/landing/src/pages/migrate.astro)                                             | Product and security           | Review regional AI processing, SSO and SCIM eligibility, support and audit status with the service owners. Recheck by 20 January 2027 or after a policy change.                                                                                  |
| [Terms](../../../apps/landing/src/components/TermsContent.astro) and [brand](../../../apps/landing/press.md) | Terms owner and communications | Review source license and logo wording. Keep customer quote reuse out of the downloadable kit until written permission covers that channel.                                                                                                      |
| [Japanese](../../../apps/landing/messages/ja.json) and [Korean](../../../apps/landing/messages/ko.json)      | Native reviewers               | Read the entire path from home to trial on a phone. Check currency, units, retention, no-card limits, English destinations and calculator errors.                                                                                                |
| [Companion](../../../apps/ios/AppStore/README.md)                                                            | iOS release owner              | On the currently distributed build, sign into a test organization, open a dashboard, switch regions and receive a test page. Confirm the listing text before submission.                                                                         |
| [Incident](../../../apps/landing/src/components/home/IncidentStory.astro)                                    | Developer relations            | The current walkthrough uses the failed trace and a labeled illustrative MCP example. For a recording, capture a fired staging alert, trace, linked log and read-only MCP session for that exact request. Keep IDs consistent through redaction. |

For a recording, use synthetic orders in staging. Save the alert time and time zone, request route, full trace ID and payment span ID. Confirm the request is inside the alert window. Start with `search_traces`, then pass the returned full ID and timestamp to `inspect_trace`. Check the linked log's IDs and time. Show the coding client inspecting its own checkout separately. End on the finding. A proposal requires triage permission, a real issue ID and a patch summary. Record a separate authorized write only if useful. Never display credentials or production customer data.

## Two customer interviews

**Small team switching providers.** Ask the engineering lead to walk through one investigation before and after the switch. What prompted the search? Which service moved first? How much engineering time did the pilot and cutover take? Which tools stayed? Match decoded volumes, retention, sampling, seats, contract terms and overlap before comparing monthly charges. Request a redacted invoice or usage export for each period and one trace screenshot.

**Platform team at scale.** Ask the on-call owner to reconstruct an incident. What alerted, who responded, what did they check, and how did they verify recovery? Record the time window, deployment changes, traffic, number of services, p95 or p99 definition and denominator. Ask what remained difficult. Request an incident timeline and permission to show a sanitized span. Attribute improvements to the changes the team made.

**Invitation draft**

> Could we spend 25 minutes walking through a production issue your team investigated with Maple? We’d like to understand what you used before, what changed and what you still do elsewhere. A sanitized example is enough. We’ll send the exact text and images for review before anything goes public.

For each story, record the source and date of each number, a named reviewer, their role, approved quote and screenshot, approved channels, review date and any expiry. Ask separately for website, press kit and social use. Have the customer approve the final layout. If a number cannot be substantiated, publish the workflow alone with permission.

## Distribution drafts

**Developer social post**

> A checkout returned HTTP 500 after 5.09 seconds. The payment span took 5.04 seconds. Before tuning the INSERT, check the exception. The service spent five seconds waiting for a database connection. [Inspect the trace](https://maple.dev/#how-it-works).

**Email for an opted-in evaluator who requested migration help**

Subject — What would one service cost on Maple?

> Start with a day of typical traffic. Separate logs, traces and metrics, then choose how long you keep each one. The [monthly estimator](https://maple.dev/pricing/#calculator) shows ingest and storage separately. To check coverage, [run one service in parallel](https://maple.dev/migrate/) and compare a known trace before switching any alerts.

**Setup follow-up for a requested trial reminder**

Subject — Did your first request appear?

> If you used the setup prompt without a key, the test only checks connectivity. Copy a private ingest key from Settings → Ingestion into your server environment, confirm the region, restart your app and send one request. [Check the service name and trace](https://maple.dev/docs/getting-started/quickstart/). Please keep the key out of email.

Check existing onboarding messages and opt-outs before scheduling. Suppress the reminder after a verified request. Keep alerts, incident updates and digests separate.

## Measurement and decision

1. **Validate attribution first.** In US and EU test workspaces, check one new visitor through signup, workspace creation, ingest and paid status. Confirm deduplication at the organization level, region, original landing route, time zone and billing status. Exclude staff, preview, synthetic and test-only data. Do not copy raw telemetry across regions.
2. **Compare one change at a time.** Use the corrected demo and prices in both variants. Compare the checkout headline with “Find the request behind a production alert.” Keep audience assignment stable. Then compare the walkthrough action against the setup action. Decide the sample size, minimum meaningful effect and end date from baseline data before enrollment.
3. **Primary outcome.** Count unique eligible visitors with a new organization that reaches real backend data within 24 hours of signup, divided by eligible first visits in that arm. Track signups and first data separately. The existing hourly milestone cannot establish time to first trace in minutes. Use a verified request timestamp before making a speed claim.
4. **Separate paths.** For agents, compare successful copies, actual onboarding handoffs, completed runs and verified requests. For browser-only installs, check for the first linked session or product event. For Local, report docs and successful install copies as intent. Preserve offline use. For sales, record source, qualified meetings, pilot starts, parity results and go/no-go decisions.
5. **Follow through.** Compare paid organizations at day 30 for fully matured cohorts, excluding trials and internal workspaces. Report uncertainty, traffic mix, missing joins and refund or cancellation rates. A higher click rate alone does not establish a win.
