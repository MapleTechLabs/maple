---
title: "Billing, plans, and usage allowances"
description: "Maple Startup plan, 14-day free trial, per-signal allowances and overage rates, AI credits, overage caps, add-ons, and plan management."
group: "Reference"
order: 11.5
navLabel: "Billing and plans"
---

Maple bills by usage on one self-serve plan, **Startup**, with add-ons on top. Every new organization starts on a free trial. Manage billing under **Settings → Billing & usage**; changing the plan, caps or add-ons needs the **Manage billing** permission, which only the Admin role holds by default (see [Roles and permissions](/docs/reference/roles)).

Current prices are on the [pricing page](/pricing). The numbers below come from the same plan catalog.

## Free trial

A new organization starts a 14-day free trial. No card is needed.

- Logs, traces and metrics each include 100 GB during the trial. Session and event allowances match [Startup](#startup-plan).
- Every allowance is a hard cap: when a signal reaches it, ingest for that signal pauses, and the ingest API answers `402` (see [Ingest API](/docs/reference/ingest)). Nothing is billed.
- The trial includes 10 uptime monitors. Creating an 11th fails until you add a card.
- Maple AI (chat, investigations, code review and security audits) starts once a card is on file.
- An organization gets one trial.

The **Free trial** panel at the top of **Settings → Billing & usage** shows the days left. Click **Add card** to lift the caps right away. Adding a card starts Startup with the trial's remaining days, so the card is first charged when the trial would have ended.

If the trial ends without a card, the organization has no active plan: ingest is refused with `402` and Maple AI stays off until you subscribe.

## Startup plan

Startup is a monthly base price plus usage. Each signal has its own allowance per billing cycle, and usage past it is billed at the signal's rate.

| Feature         | Included each cycle | Past the allowance                         |
| --------------- | ------------------- | ------------------------------------------ |
| Logs            | 100 GB              | $0.15 per GB ingested                      |
| Traces          | 100 GB              | $0.15 per GB ingested                      |
| Metrics         | 100 GB              | $0.15 per GB ingested                      |
| Profiles        | 10 GB               | $0.60 per GB                               |
| Session replays | 5,000 sessions      | $0.002 per session                         |
| Product events  | 1,000,000 events    | $5 per 1,000,000 events (billed per 1,000) |
| Uptime monitors | 10 monitors         | $0.50 per monitor per month                |
| AI credits      | 1 credit            | $1 per credit                              |

Startup costs $39 per month plus usage. [Estimate your bill](/pricing#calculator).

**Storage is separate from ingestion.** Each month includes 100 GB-months each for logs and traces, 300 for metrics and 10 for profiles. Storage above each allowance costs $0.15 per GB-month. A GB kept for a full month uses one GB-month. Keeping more data, or keeping it longer, can exceed the storage allowance even at default retention. The free trial includes storage at no charge.

**How volume is measured.** Per signal, on the decoded OpenTelemetry payload: the bytes your spans, log records and metric points take once the ingest endpoint unpacks them, before compression. Allowances are not pooled: sending 250 GB of logs and 10 GB of traces bills 150 GB of log overage. Data an ingest rule drops is never metered, and the usage table shows how much each signal dropped.

**Profiles** are billed per GB of decoded OTLP profile data. They are priced above the other signals because a profile takes far more storage than its size on the wire.

How long each signal is kept is on [Retention](/docs/reference/retention). Enterprise plans add higher volume, custom retention and priority support; use **Talk to the founder** in the billing settings or the [pricing page](/pricing).

### Add-ons

Add-ons are billed monthly with your plan.

| Add-on                        | Price      | What it does                                                                                                     |
| ----------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------- |
| Bring Your Own OpenRouter Key | $15/month  | Maple AI runs on your own OpenRouter key, and its tokens stop drawing AI credits. Add it under **Settings → AI** |
| Single sign-on                | $100/month | One SAML or OIDC connection. See [Single sign-on](/docs/reference/single-sign-on)                                |
| SCIM provisioning             | $100/month | Member provisioning on top of single sign-on                                                                     |
| Bring Your Own Cloud          | $99/month  | Adds **Settings → Data platform**, where you connect your own ClickHouse                                         |

## AI credits

Maple AI is billed in AI credits. One credit is one dollar: each model call is priced at what the model provider charged, plus 20%.

These draw on AI credits:

- Chat
- Investigations
- Code review
- The Slack and Discord bot
- Security audits: the model cost with the same 20% added, plus a sandbox fee per audit agent

Startup includes 1 credit per cycle, and each credit past it costs $1. During the free trial Maple AI waits for a card, so no credits are used.

To see where credits went, open **Settings → Billing & usage** and click **Details** on the AI credits row of the usage table, or go to `/settings/billing/ai-credits`. The page shows this cycle's credits, the feature they went to most, a table by feature and one by model, and code review spend by repository (reviews, credits per review and re-reviews).

With the **Bring Your Own OpenRouter Key** add-on, Maple AI runs on your own OpenRouter key and those tokens are not metered as AI credits.

## Overage caps

A cap limits paid overage for one feature. Set caps in the **Usage** table under **Settings → Billing & usage**:

1. Find the feature's row and edit its **Overage cap**.
2. Enter the overage you allow past the included amount, or `0` for no overage. Leave it empty to remove the cap.

The row then shows where usage stops. Once a feature reaches its cap, new data for that feature is rejected (ingest answers `402`) until the cycle resets or you raise the cap. For AI credits, AI features pause instead. Caps are per feature, so a logs cap never stops traces.

The **This cycle** panel shows **Spent so far**, a **Projected** total at this cycle's daily rate, and a **Maximum invoice**: the plan and its active add-ons plus every overage cap. Maximum invoice reads **Uncapped** while any paid feature has no cap, and **Set caps** opens the cap editor on the first feature without one. Storage cannot be capped, so on a plan that bills storage past the included amount it always reads **Uncapped**.

The panel's chart shows cumulative spend by feature over the cycle, and **Cost breakdown** splits the amount spent so far into the plan, each add-on, uptime monitors past the included ones and usage overage. Amounts exclude taxes and credits.

## Change your plan

Open **Settings → Billing & usage**:

- **Compare plans** lists the plans and add-ons you can switch to. **Subscribe** starts a plan; on the free trial the button reads **Add card**.
- **Manage billing** opens the billing portal, where you change or cancel the plan. Plans are billed monthly and can be canceled any time.
- Past invoices are listed on the same page, with a link to each.

### Bill through another organization

An admin of several organizations can move one organization's billing to another they administer: one plan, one usage pool and one invoice, with each organization's data kept separate. Use **Bill through another organization** in the billing settings. If the organization had its own plan, it is canceled at the end of its current period. The paying organization lists the others under **Billed organizations**, with each one's usage this cycle. Paying for other organizations is not on the self-serve plan: contact support to turn it on.
