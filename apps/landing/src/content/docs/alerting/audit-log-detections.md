---
title: "Audit log detections and security alerts"
description: "Create audit log detections under Security → Detections in Maple to alert on failed sign-ins, role changes, credential rotation, or refused requests."
group: "Alerting"
order: 7
navLabel: "Audit log detections"
---

A **detection** counts matching audit events and opens an [incident](/docs/alerting/incidents) when a threshold is reached within a time window—for example, 5 or more failed sign-ins in 10 minutes.

Detections are managed under **Security → Detections** by organization admins and by members with a [custom role](/docs/reference/roles) that has **Read the audit log**. Unlike standard [alert rules](/docs/alerting/alert-rules), they do not use the telemetry query modes or the `/v2/alerts/rules` API.

## Start a detection

There are two ways to create one:

- **From templates:** Open **Security → Detections** and click **New detection**. Before your organization has any detections, the page offers eight ready-made templates:
    - A member added or removed
    - A permission or role changed
    - A credential created, rotated, or revoked
    - A burst of refused requests
    - Repeated sign-in failures
    - A force push to a default branch
    - A force push to someone else's pull request
    - A push refused by a ruleset
      Picking a template pre-fills the editor; nothing is created until you save.
- **From the audit log:** Filter events under **Security → Audit log** and click **Alert on these events**. The editor opens pre-filled with your selected **Platform**, **Category**, and **Outcome** (actor filters are not carried over).

## Matching and thresholds

A detection matches events by **Platform**, **Category**, and **Outcome** (each can stay on **Any**), plus an optional **Action** as named by the platform—such as `team.member.role.updated` or `push.forced` for [GitHub](/docs/integrations/github#audit-log). An action also matches the more specific actions under it: `push.forced` counts `push.forced.default_branch` too. With no filters set, it counts every audit event. A detection never matches on who acted.

| Field    | Values                                      |
| -------- | ------------------------------------------- |
| Count    | 1 to 100,000 events                         |
| Window   | 5 minutes to 24 hours                       |
| Severity | Warning or Critical                         |
| Notify   | Up to 20 notification destinations, or none |

An organization can have up to **50 detections**, each evaluated every minute.

## Incidents, privacy, and deletion

- When a detection fires, it opens an [incident](/docs/alerting/incidents) and notifies its [destinations](/docs/alerting/notification-destinations). Notifications carry only the count of matching events—never raw event details or who caused them. A detection with no destinations still opens an incident in the inbox.
- Every member of the organization can see a detection's name and that it fired. The underlying audit events remain visible only to admins and roles with **Read the audit log**, in **Security → Audit log**.
- Deleting a detection also deletes the incidents it opened, including open ones.

## Next steps

- [Alert rules](/docs/alerting/alert-rules): threshold, query builder and SQL rules on telemetry signals.
- [Notification destinations](/docs/alerting/notification-destinations): route security incidents to Slack, PagerDuty, email, or webhooks.
- [GitHub integration](/docs/integrations/github#audit-log): stream GitHub organization and repository audit events.
- [Fleet integration](/docs/integrations/fleet#audit-log): stream Fleet device management activity into the audit log.
- [AWS integration](/docs/integrations/aws): stream CloudTrail management write events into the audit log.
