---
title: "How alert rules are evaluated"
description: "How Maple checks an alert rule: windows and check intervals, skipped checks, no data, minimum samples, and the query time limits for SQL rules."
group: "Alerting"
order: 1.5
navLabel: "Rule evaluation"
---

This page covers what happens on each check of an [alert rule](/docs/alerting/alert-rules). You do not need it to create a rule. Read it when a rule fires when you did not expect it to, or never fires.

## Windows and checks

Maple checks every enabled rule on its check interval. Each check aggregates the last **Window** minutes, so a 5-minute window checked every minute is a rolling 5 minutes re-scored every 60 seconds.

Each check is **breached**, **healthy** or **skipped**:

- An incident opens after **Breaches to fire** breached checks, in a row or, with **Out of the last** set, within the last N checks.
- It resolves after **Resolve after** healthy checks in a row.
- A skipped check counts neither as a breach nor as healthy. It leaves the breach and healthy counters where they were.

## Skipped checks and no data

A check is skipped when its window has no data, or fewer samples than **Minimum samples**. A window with no data is treated like this:

| Rule                                                    | A window with no data |
| ------------------------------------------------------- | --------------------- |
| **Alert when there is no data** on (`alert_on_no_data`) | Counts as a breach.   |
| **Throughput** with is below or is at or below          | Counts as zero.       |
| Any other rule                                          | Is skipped.           |

Turn **Alert when there is no data** on for **SQL** rules, where a query that stops matching otherwise goes quiet instead of firing.

On a split rule the setting watches each group. Once a check has seen a group, a later check without it counts as a breach for that group. Its incident stays open until the group reports again, someone resolves it, or the group has sent no data for 24 hours. After those 24 hours the rule stops expecting the group and resolves its incident, with an all-clear that says so. Resolving the incident by hand does the same at once, which is how you retire a host or a queue that is gone for good.

- A group the rule has never seen opens nothing, so a query that matches nothing stays quiet. Use a rule with no split to catch that.
- Resolving a group's incident by hand retires the group only if the last breach the incident recorded was for no data, whatever first opened it. If its last recorded breach read a value, the group going silent afterward still fires. A check skipped for too few samples records nothing on the incident.
- The 24 hours count from the last check that read data for the group. For a group that reports steadily that time is saved every 5 minutes, so the incident can resolve up to 5 minutes early. A report that follows a check without data is saved at once. A group that reports again later is a group like any other.
- While a live alert flow handles the rule, its incidents belong to the flow, and resolving one by hand does not retire the group. After 24 hours without data the rule ends the group's episode, and the flow's all-clear says the group sent no data for 24 hours. Switch the rule off and on to make it forget its groups at once.
- Changing what the rule measures (its query, filters, environments or split), changing this setting, or switching the rule off and on, makes it forget every group and start over. A group has to report again after that before its absence can fire.
- A rule checks at most 50 missing groups on each check, those not yet firing first. The groups past that limit are not checked and do not fire; one that already has an incident keeps it open.
- The rule resolves an incident on the 24 hours alone only for a group it checked within the last 2 hours. For a group past the limit, or a rule whose checks failed for longer than that, the incident is closed the way the next paragraph describes for the setting off. On a rule a live alert flow handles there is no time limit in that case: the group's episode ends once its services send telemetry again.

With the setting off, a missing group is skipped. If it has an open incident, Maple checks whether its services still send telemetry at half their usual volume or more, and resolves the incident when they do. When their telemetry has stopped, the incident stays open for up to 6 hours and then resolves. When it still arrives at less than half its usual volume, the incident stays open for three windows (at least 30 minutes) and then resolves. When Maple cannot run that check at all, the incident stays open until it can.

That check covers the group's own service on a rule split by service, and the rule's services otherwise. A rule with no service filter that is split by something else, such as HTTP status, is checked against the whole organization, so telemetry from any service resolves the incident, as long as the organization still sends at least half its usual volume.

On an **SQL** rule that returns a `group` column, the setting counts a breach when the query returns no rows at all, and for a group whose row has no value or zero samples.

## Minimum samples

The **Minimum samples** check runs before the threshold comparison, and a window counted as zero still has zero samples.

For **Throughput** the sample count is the signal. A drop rule with the editor's default of 50 skips every window below 50 requests, including a full outage, and cannot fire for those windows. Set **Minimum samples** to 0 for throughput drop rules, as the **Throughput drop** template does. Then traffic stopping entirely fires the rule.

Short windows on low-traffic services are noisy, because a few slow or failed requests move the value a long way. Raise **Minimum samples** or widen the window for those services.

Under its chart, the editor counts the windows the rule would skip and says why.

## Check interval

**Check every** (`evaluation_interval_minutes` in the API) sets how often a rule is checked: every 1, 5, 10, 15, 30 or 60 minutes. Leave it on **Auto** and Maple derives it from the window: a fifth of the window, between 1 and 5 minutes. The window must be at least as long as the interval, so no data falls between two checks.

## Query time limits

An **SQL** rule's query gets more time when the rule is checked less often:

| Check interval     | Query time limit |
| ------------------ | ---------------- |
| Under 5 minutes    | 5 seconds        |
| 5 minutes          | 15 seconds       |
| 10 minutes or more | 25 seconds       |

The editor times one check of an **SQL** rule as you write it and shows **Query time** against the limit of the picked interval. Each option under **Check every** shows its limit.

- When the query is too slow for the picked interval, the editor blocks saving until you pick a longer interval or make the query cheaper.
- When the query is close to its limit, the editor suggests cheaper filters, such as a service filter.

The same timing comes back as `query_timing` from `POST /v2/alerts/rules/preview` and in the `preview_alert_rule` MCP tool.

When a rule's query hits its time or memory limit 3 checks in a row, Maple slows the rule down to the next interval that raises that limit. The interval never goes past the window. The rule shows when it was slowed down and which interval it runs at. Saving the rule resets the slowdown, so make the query cheaper or pick a longer interval first.

## Next steps

- [Alert rules](/docs/alerting/alert-rules): create a rule.
- [Incidents](/docs/alerting/incidents): what happens after a rule fires.
- [SQL reference](/docs/reference/sql): the macros an SQL rule uses.
