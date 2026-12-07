---
title: "Alert incidents and lifecycle"
description: "How Maple alert incidents open, renotify, hold on missing data, and resolve—plus acknowledging, silencing, timelines, and payloads."
group: "Alerting"
order: 2
navLabel: "Incidents"
---

An **incident** tracks an active breach from an [alert rule](/docs/alerting/alert-rules), [SLO](/docs/alerting/slos), [uptime monitor](/docs/alerting/uptime-checks), [audit log detection](/docs/alerting/audit-log-detections), or [cost budget](/docs/cost/overview). Maple opens it, notifies the configured [destinations](/docs/alerting/notification-destinations) or [escalation chain](/docs/alerting/escalation-chains), repeats notifications while the breach continues, and resolves it when the signal recovers. (Customer-facing [status page incidents](/docs/alerting/status-pages) are managed separately.)

A rule that evaluates several groups (several services, or a **Split by**) keeps a separate incident for each group. One slow route opens one incident. It does not open or resolve the others.

## Lifecycle

Maple checks every enabled rule on its check interval, 1 to 60 minutes (see [Check interval](/docs/alerting/rule-evaluation#check-interval)). Each check is **breached**, **healthy** or **skipped** (too few samples, or no data).

| Step     | When it happens                                                                                          | Notification |
| -------- | -------------------------------------------------------------------------------------------------------- | ------------ |
| Open     | The rule breaches on **Breaches to fire** checks, in a row or within **Out of the last** checks.         | `trigger`    |
| Renotify | The incident is still breaching and **Remind while open, every** has passed since the last notification. | `renotify`   |
| Resolve  | The rule is healthy on **Resolve after** checks in a row.                                                | `resolve`    |

Skipped checks do not move the incident either way. The breach and healthy counters keep their values until the next check that has enough data.

An incident has two statuses, **open** and **resolved**. A resolved incident stays resolved. If the rule breaches again later, Maple opens a new incident.

**Acknowledge**, in the **Inbox** or on the incident's page, marks an open incident as handled. Maple stops reminders and pending escalation chain steps for it, and the **Timeline** records who acknowledged it. An escalation from warning to critical clears the acknowledgment.

**Resolve**, on the incident's page, closes an open incident by hand. Everyone the incident notified gets the all-clear, which says who resolved it. The incident's [escalation chain](/docs/alerting/escalation-chains) stops. If the rule still breaches, Maple opens no new incident for that rule and group until a check reads healthy or reads no data, and for a day at most.

The **Inbox**, the incident's page and a rule's **History** show how long an incident stood before it was first acknowledged.

**Silence** holds back notifications for the services, tags and environments it covers until it ends: after 1 hour, 4 hours, at 09:00, or at a time you pick. Start one from a rule, an incident, or **New silence** under **Alerts → Silences**.

### Flapping

If a rule resolves and then opens a new incident for the same group within its **Remind while open, every** interval, Maple opens the incident without sending a `trigger`. The matching `resolve` is not sent either. This stops a signal that hovers around the threshold from sending a notification every few minutes.

## Waiting on data

A breach can stop appearing because the problem is fixed, or because the service stopped sending telemetry. Before it resolves an incident on an empty window, Maple checks whether the service's traffic is still arriving. It compares the current window with the traffic just before the incident opened, and with the same time the day before.

If Maple cannot confirm the traffic, the incident stays open. The **Inbox** marks it **Held**, and the incident's page shows **Waiting on data** with the reason:

| Situation                                                                     | Resolves                                                     |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------ |
| The service stopped reporting.                                                | When telemetry returns, or after 6 hours.                    |
| Traffic fell below half of its usual level.                                   | When data returns, or after 3 windows (at least 30 minutes). |
| Raw span counts fell while sample-weighted counts did not (sampling changed). | When the signal settles, or after 6 hours.                   |
| Maple could not verify telemetry for the service.                             | On the next successful check.                                |

If the breach reappears while the incident is waiting, the incident goes back to firing. If the time limit passes without a breach, Maple resolves the incident and says so in the resolve reason.

## What a notification contains

The built-in format carries:

- The rule name and the event (**Triggered**, **Re-notification**, **Resolved** or **Test**).
- The severity (**Warning** or **Critical**).
- The signal, the observed value and the threshold it was compared against.
- The group, or `all` for an ungrouped rule.
- The evaluation window.
- An **Open in Maple** link to the incident (or, without one, the affected service or the alerts list).

A rule's **Message template** replaces the title and body for Slack, Hazel, Discord, Telegram, Google Chat, Microsoft Teams, PagerDuty, incident.io and Linear destinations. Email and webhook destinations use the built-in format. PagerDuty receives a stable `dedup_key` so the trigger and resolve land on the same PagerDuty incident. The webhook payload is in the [alert webhooks reference](/docs/reference/webhooks).

If a delivery fails with an error that can be retried, Maple retries it, for up to 5 attempts in total, with a delay that doubles from 1 minute up to 15 minutes.

## Where to see incidents

- **Alerts → Inbox.** Lists every open incident with its severity, rule and group, the current value against the threshold, and how long it has been open. Below it, **Last 24 hours** charts recent incidents per rule, and **Blind spots** lists rules that cannot fire, notify or keep up: **Error**, **Stale**, **No data**, **Slowed down**, **Unrouted** and **Delivery**. When nothing is firing, **Headroom** shows how close each rule is to its threshold.
- **The incident's page.** Click an incident. The page charts the signal, shows a **Timeline** of the incident and its notifications, and links to the related traces, logs and error issue.
- **The rule's page.** Click a rule under **Alerts → Rules**. The list filters rules by **Firing**, **Blind**, **Healthy** and **Disabled**. The **Overview** tab charts the signal with the threshold and lists recent checks. The **History** tab lists past incidents, filterable by **All**, **Fired** and **Resolved**, with **Total triggered**, **Avg resolution** and **Top contributors**.
- **MCP.** `list_alert_incidents` and `get_incident_timeline` on the [MCP server](/docs/reference/mcp) return the same data to an AI assistant.

## Troubleshooting

- **An incident is stuck on Waiting on data.** The service stopped sending the telemetry the rule reads. Check the service under **Traces**. The incident resolves on its own once data returns or the time limit passes.
- **An incident opened but nobody was notified.** Check that the rule has destinations, and that none is marked disabled or auto-disabled under **Destinations** on **Alerts → Routing**. The **Delivery log** on the same page lists every attempt. A re-opened incident inside the renotify interval is silent by design (see [Flapping](#flapping)).
- **Too many notifications.** Raise **Remind while open, every**, or raise **Breaches to fire** and **Resolve after** on the rule.

## Next steps

- [Alert rules](/docs/alerting/alert-rules): the settings that control when incidents open and resolve.
- [Notification destinations](/docs/alerting/notification-destinations): where notifications go.
- [Alert webhooks reference](/docs/reference/webhooks): the webhook payload.
