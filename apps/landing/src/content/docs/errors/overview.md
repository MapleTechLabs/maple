---
title: "Error tracking, issues, and fix verification"
description: "How Maple groups error spans into issues, how an issue moves from triage to done, and how to claim, prioritize, and get notified about them."
group: "Errors"
order: 1
navLabel: "Errors and issues"
---

Maple turns error spans into **issues**. Every error span is fingerprinted, and all occurrences with the same fingerprint belong to one issue. An issue is the durable record of a bug: it has a workflow state, a severity, a lease for whoever is working on it, and a history. The **Errors** page lists your issues. Each issue page shows its stack, its occurrences, and the traces behind them.

An issue can flare up many times. Each flare-up is an **incident** under the issue. The issue is the bug; incidents record when it was active.

## What counts as an error

An error is a span with status `Error`. Log severity does not create errors.

Maple reads exception details from the span in this order:

1. The first `exception` span event: `exception.type`, `exception.message`, and `exception.stacktrace`.
2. The span's status message, when there is no `exception` event. (For [fingerprinting](/docs/errors/grouping#fingerprints), a non-empty span status message takes precedence over the exception message.)
3. The span attributes `exception.type`, `exception.message`, and `exception.stacktrace`, then `error.type` and `error.message`—used only when the span has neither an `exception` event nor a status message.

If none of these are set, the error is labeled **Unknown Error**. Record exceptions on the span (most SDKs have a `recordException` call) to get a useful title and stack.

HTTP 4xx spans are skipped unless they carry real exception data. A span with status `Error` and a 400 to 499 status code is ignored when it has no exception event, no `exception.type` attribute, and an `error.type` that is empty or equal to the status code. 5xx spans are always kept.

See [Errors and exceptions](/docs/concepts/otel-conventions#errors-and-exceptions) for the attributes to set.

## How errors are grouped

Grouping happens in two steps. Each error span gets a fingerprint from the organization, the service, the exception type, its top 3 stack frames (your own code first) and a normalized message, so IDs and numbers in a message do not split it. A grouping key then merges fingerprints that are the same bug, for example the same specific error type and message thrown from different places. The environment is not part of either, so the same bug in staging and production is one issue.

You can change the result: set `maple.fingerprint` in code, add grouping rules for your organization, merge issues, or split a fingerprint back out. The **Grouping** tab on an issue page explains why each fingerprint is there. See [Error grouping](/docs/errors/grouping) for the full rules.

Minified browser code renames functions and files on every deploy. Upload [source maps](/docs/errors/source-maps) so stacks show your original code and browser errors group on it.

### Set the grouping yourself

When the automatic grouping splits one bug into several issues, or merges two, set a `maple.fingerprint` attribute on the error span or its exception event. Every error in a service with the same value becomes one issue, unless the value contains `{{default}}`: that keeps the automatic grouping and splits it further. Use a fixed name for the failure, never a per-request value. See [Set the grouping yourself](/docs/errors/grouping#set-the-grouping-yourself) for the details and examples.

### When a fingerprint becomes an issue

A new fingerprint becomes an issue on its first occurrence, usually within a minute of the error. This holds while your organization has opened fewer than 10 error issues in the last 24 hours. When several new fingerprints arrive in the same minute, they share the slots that are left, oldest first.

Once your organization has opened 10 error issues in the last 24 hours, a new fingerprint becomes an issue only after 3 occurrences. An organization gets there during a bad deploy, for example, or when a missing migration throws many different errors at once. The 3-occurrence rule keeps a storm of one-off errors from burying the issues that matter.

While a fingerprint waits for its 3 occurrences:

- It notifies nobody.
- Maple looks at it again only when it recurs, so it can keep waiting after slots free up.
- It is dropped after 7 days without a new occurrence.

Issues come from three sources. The **Source** filter names them:

- **Exceptions**: fingerprinted errors from spans.
- **Alert rules**: opened by an [alert rule](/docs/alerting/alert-rules), one per rule and group.
- **Integrations**: raised by a connected system, such as a [PlanetScale](/docs/integrations/planetscale) event.

## Issue states

| State           | Set by        | Meaning                                                |
| --------------- | ------------- | ------------------------------------------------------ |
| **Triage**      | Maple, or you | New and not yet looked at.                             |
| **Todo**        | You           | Accepted, not started.                                 |
| **In progress** | You           | Someone holds the lease and is working on it.          |
| **In review**   | You           | A fix is proposed or a pull request is attached.       |
| **Verifying**   | Maple         | The fix merged. Maple is watching for new occurrences. |
| **Done**        | You, or Maple | Fixed.                                                 |
| **Regressed**   | Maple         | It was done, and it fired again from a newer build.    |
| **Won't fix**   | You           | Suppressed, forever or until a snooze time.            |
| **Cancelled**   | You           | Closed for good. Cannot be reopened.                   |

Maple sets **Regressed** and **Verifying** itself. You cannot pick them.

### Regressions

A **Done** issue becomes **Regressed** when a new occurrence arrives more than 1 hour after it was resolved, from a `service.version` that was not running when it was resolved. Occurrences from the old build only update counts. They open no incident and send no notification. If your services report no `service.version`, any occurrence after the 1-hour grace period is a regression.

**Regressed** is distinct from **Triage** so the next person can see the bug was fixed once before.

### Won't fix and snooze

**Won't fix** suppresses an issue. With a snooze time, the issue returns to **Triage** when the snooze expires. Pick **Snooze for** 1, 7 or 30 days in the issue's status menu, or set any time with the `transition_error_issue` MCP tool (`snooze_until`). The issue page shows when the snooze ends.

### Fix verification

Attach a GitHub pull request to an issue from the **Pull requests** panel (**Attach**). This requires the [GitHub integration](/docs/integrations/github). When the pull request merges, the issue moves to **Verifying** and a **Fix verification** card shows progress:

- **Watching**: Maple is counting occurrences after the merge. The window is sized to see about 20 occurrences at the pre-merge rate, within a range set by severity: 30 minutes to 1 day for critical, 1 hour to 3 days for high, 4 hours to 7 days for medium, and 12 hours to 14 days for low or unset.
- **Fix holds**: no occurrences from builds that postdate the merge. Issues with low, medium, or no severity close as **Done** automatically. High and critical issues show the verdict and wait for you to close them.
- **Still broken**: the error kept firing. The issue returns to **In progress** or **In review**.
- **Inconclusive**: the window ended without a clear answer. After a first inconclusive check, Maple watches for longer.
- **Stopped**: verification was abandoned.

### Archiving

**Done** issues resolved more than 14 days ago are archived. Archived issues are deleted after 90 days.

## Claim an issue

An issue has one lease at a time, so two people (or two agents) do not fix the same bug. In the issue sidebar under **Lease**:

- **Claim** takes the lease and moves a **Triage**, **Regressed**, or **Todo** issue to **In progress**.
- **Extend** renews it.
- **Release** gives it up. An **In progress** issue returns to **Todo**.

A lease lasts 30 minutes by default. Any action by the holder renews it. When the lease expires, an issue still **In progress** returns to **Todo**.

Moving an issue to **In progress** also takes the lease. Claiming fails while someone else holds the lease.

## Severity

Severity is **Critical**, **High**, **Medium**, **Low**, or not set. Set it from the **Severity** select in the issue sidebar, or for several issues at once from the bulk bar. A severity you set by hand overrides one set by an agent or an alert rule.

To route issues to destinations by severity:

1. Open **Settings → Automation** and turn on **Severity escalation**.
2. Pick destinations per severity.
3. Click **Save policy**.

Only engineers and admins can change this policy.

**Min. AI confidence** on each severity sets how confident an AI diagnosis must be to notify. A severity you set by hand bypasses it.

To see what the saved policy would do, pick a severity, decision source and AI confidence under **Policy simulator**, then click **Evaluate policy**.

Escalation fires once per issue and severity level, and only upward. When a manual severity change would notify destinations, Maple asks you to confirm with **Change severity and notify**.

## Notifications

The error notification policy decides when Maple sends an issue to your [notification destinations](/docs/alerting/notification-destinations). Defaults:

| Event                     | Default |
| ------------------------- | ------- |
| First seen (new incident) | On      |
| Regression                | On      |
| Incident resolved         | Off     |

No destinations are selected by default, so nothing is sent until you add one.

The minimum occurrence count (`min_occurrence_count`, default 1) is compared with the number of occurrences an incident opens with. It does not change when an issue opens.

- With the default of 1, a new error notifies on its first occurrence, unless the next rule applies.
- Once your organization has opened 10 error issues in the last 24 hours, new errors need 3 occurrences to become an issue whatever the policy says. A first-seen notification then needs at least 3, or the minimum count when that is higher.
- For a regression the minimum count applies as set.

The count is checked once, when the incident opens. An incident that opens with fewer occurrences than the minimum sends no first-seen notification, even if more arrive later.

### Change the policy

Engineers and admins can change it:

1. Open **Settings → Automation** and find **Error tracking notifications**.
2. Under **Destinations**, pick where notifications go. If the list is empty, click **Add a destination** first.
3. Turn **First seen**, **Regression** and **Auto-resolve** on or off, and set **Min. occurrence count** and **Notification severity**.
4. Click **Save notification policy**.

**Auto-resolve** sends a resolve when an incident that notified goes quiet, or when its issue is marked **Done**. On PagerDuty and incident.io that closes the page it opened.

To notify for only some services or environments, fill in **Environment & service scope**. Each field takes comma-separated names, ignores case and accepts `*` wildcards, such as `preview-*`. Exclusions win over inclusions. When **Only environments** is set, errors without an environment do not notify.

To send environments to different places, click **Add environment route** and pick its destinations. The default destinations receive everything no route matches, including errors without an environment. A route with no destinations also falls back to them.

### Change the policy from an assistant

The `get_error_notification_policy` MCP tool reads the policy, including each destination's name and ID. Engineers and admins change it with `update_error_notification_policy`, which covers the same settings.

- Fields you leave out keep their value.
- `destination_ids` replaces the list. Pass `[]` to clear it.
- An empty string is rejected rather than read as "no destinations".

An incident opens when an issue fires with no open incident. It resolves after 30 minutes without new occurrences, or when the issue is marked **Done**.

## The Errors page

The page opens with a stat strip: error count, share of all spans, and affected services and traces.

<figure class="shot">
  <img src="/screenshots/docs/errors-01-list.webp" alt="The Errors page on the Open tab: a stat strip with error count, share of spans, services and traces, then a list of issues with a 24-hour trend, event count, service, status and last seen time, next to service, environment and source filters." loading="lazy" />
  <figcaption>The Errors page. Each row is an issue, with its trend over the last 24 hours.</figcaption>
</figure>

Tabs filter by state:

| Tab        | States                                          |
| ---------- | ----------------------------------------------- |
| **Open**   | Triage, Regressed, Todo, In progress, In review |
| **Closed** | Verifying, Done, Cancelled, Won't fix           |
| **All**    | Every state                                     |

Each row leads with the error's message, with its service and type below. Columns: **Issue**, **Trend · 24h**, **Events**, and **Last seen**. A row also shows its severity if one is set, its status once it has left Triage, and its investigation, comments, pull requests and assignee if it has any. The trend and event counts cover the last 24 hours. The list covers all time.

- Sort by **Impact** (default), **Most recent**, or **Severity**. **Impact** puts new and regressed issues first, then earlier ones, each by events in the last 24 hours. Alert and integration issues come last.
- Filter by severity, and in the sidebar by **Regressed only**, **Service**, **Environment**, and **Source**.
- Select rows to **Claim** them, change **Severity** or **Move to** a new state in bulk. Right-click a row and choose **Select**, or press `x` on the focused row, and every row shows a checkbox. **Merge** folds duplicate issues into the one you keep, which takes their occurrences. The others are archived.
- Right-click a row for **Change status**, **Open in new tab**, **Copy link**, **Copy ID**, and **Copy agent prompt**.

The list loads 50 issues at a time. Click **Load more** for the next page.

## The issue page

The header shows the service, the error title, severity, state, and an **Open incident** marker while one is open. It has four tabs (alert-backed issues show **Overview** and **Activity** only):

- **Overview**: **What broke**, with the exception and where it was **Raised at** (the top stack frame); the **All time** event count, **First seen** and **Last seen**; an occurrence chart; and an **Incidents** table with each incident's status, reason (**First seen**, **Regression**, or **Manual**), and event count.
- **Occurrences**: **Latest occurrences**, with time, service, message, and a link to each trace. Shown for issues from spans.
- **Activity**: a timeline of state changes, claims, and comments. Add a comment with **Comment**. Markdown is supported.
- **Grouping**: the fingerprints grouped into this issue, why they matched, and controls to split a fingerprint out. Shown for issues from spans. See [Error grouping](/docs/errors/grouping).

<figure class="shot">
  <img src="/screenshots/docs/errors-02-issue.webp" alt="An issue page for @maple/cli/ServerError: the error message, culprit and fingerprint, event counts with first and last seen, an occurrences chart, a linked investigation, and a details panel with status, severity, priority, scope and pull requests." loading="lazy" />
  <figcaption>An issue page. The right panel holds state, severity, lease and linked pull requests.</figcaption>
</figure>

The sidebar holds **Details** (status, severity, priority, assignee), **Scope** (service, environment, issue ID), **Lease**, **Pull requests**, and **Fix verification**.

The header's menu has **Copy agent prompt**, which copies a prompt with the issue context for a coding agent, plus **Copy fingerprint** and **Copy link to issue**.

## Work with issues from an assistant

The [MCP server](/docs/reference/mcp) covers the whole workflow:

| Tool                                       | What it does                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| `list_error_issues`                        | List issues by state, severity, source, service, or last seen time.    |
| `find_errors`                              | Error types with their fingerprints and counts.                        |
| `error_detail`                             | Sample occurrences and logs for one fingerprint.                       |
| `list_error_issue_events`                  | An issue's activity history.                                           |
| `list_error_incidents`                     | Incidents under an issue.                                              |
| `claim_error_issue`, `release_error_issue` | Take or give up the lease.                                             |
| `transition_error_issue`                   | Change state, with an optional `snooze_until` for Won't fix.           |
| `transition_error_issues`                  | Change the state of up to 200 issues at once.                          |
| `merge_error_issues`                       | Fold up to 50 duplicate issues into one.                               |
| `set_issue_severity`                       | Set severity. Never overrides a severity set by hand.                  |
| `comment_on_error_issue`                   | Add a comment.                                                         |
| `propose_fix`                              | Claim the issue, move it to In review, and optionally attach a PR URL. |
| `link_pull_request`                        | Attach a GitHub pull request. Its merge starts fix verification.       |
| `get_error_notification_policy`            | Read the notification policy and its destinations.                     |
| `update_error_notification_policy`         | Change the notification policy (engineers and admins only).            |

## Troubleshooting

- **Errors show in traces but no issue appears.** The errors check runs every minute, so allow a minute or two. If your organization opened 10 or more error issues in the last 24 hours, a new fingerprint needs 3 occurrences to become an issue. Also check that the span status is `Error`, and that a 4xx span carries an exception.
- **Many issues titled "Unknown Error".** Your spans set status `Error` without an exception. Record the exception on the span.
- **One bug is split across many issues.** Open the issue's **Grouping** tab to see which rule keyed it. Put variable data in attributes instead of the exception message, or merge the issues. See [Error grouping](/docs/errors/grouping#troubleshooting).
- **A fixed issue keeps regressing.** Old instances are still running. Set `service.version` on your services so occurrences from pre-fix builds do not count as regressions.
- **No notifications arrive.** The policy has no destinations by default. Add one under **Settings → Automation → Error tracking notifications**, and check that the environment and service scope there includes the issue. See [Change the policy](#change-the-policy).

## Next steps

- [Traces](/docs/explore/traces): inspect the requests behind an occurrence.
- [Error grouping](/docs/errors/grouping): grouping rules, merging and the Grouping tab.
- [Source maps](/docs/errors/source-maps): readable stacks for minified browser code.
- [Notification destinations](/docs/alerting/notification-destinations): set up Slack, email, and webhooks.
- [GitHub](/docs/integrations/github): attach pull requests and verify fixes.
- [MCP server](/docs/reference/mcp): let a coding agent triage and fix issues.
