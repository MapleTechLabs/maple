---
title: "GitHub integration: Actions & audit log"
description: "Install the Maple GitHub App to trace GitHub Actions runs and logs, resolve commit SHAs in telemetry, stream audit events, and power AI investigations."
group: "Integrations"
order: 4
navLabel: "GitHub"
icon: "github"
---

The Maple GitHub App syncs your repositories and their commit history into Maple. You install the app, choose which repositories to share, and pick one branch to track per repository. Maple backfills the last 90 days of commits on that branch and keeps it current through GitHub webhooks.

Once connected, the integration does four things:

- **Commit context in telemetry.** When your services report the `vcs.ref.head.revision` resource attribute, Maple resolves the SHA against synced commits. The trace view and service pages show a commit hover card with the author, message and a link to GitHub.
- **CI traces.** Every finished GitHub Actions run becomes a trace under the `github-actions` service: the run is the root span, each job a child span, and each step a span inside its job. No workflow changes are needed. Each job's log comes along as logs on those spans.
- **Audit log.** Maple writes changes to the organization's people, access, repositories, protections, force pushes, and more to **Security → Audit log**, in categories you pick. Only organization admins can read the audit log.
- **Source code for Maple's agents.** [Investigations](/docs/investigations/overview) and [pull request code review](/docs/code-review/overview) read your repositories through the app installation, so they can go from an exception in a trace to the code that raised it. These reads are not offered to third-party assistants on the [MCP server](/docs/reference/mcp).

## Prerequisites

- Permission to install GitHub Apps on the personal account or organization that owns the repositories.

## Set up

### 1. Connect the GitHub App

In Maple, open **Sources**, click **Connect source** and pick **GitHub**. Click **Connect GitHub**. GitHub opens in a new window and asks you to authorize Maple. If the **Maple GitHub App** is not installed on any account you own, GitHub then walks you through installing it. During install you choose the scope:

- **All repositories**: Maple syncs every repository the account can access, including ones added later.
- **Only select repositories**: Maple syncs only the repositories you pick. You can change the selection from GitHub at any time.

When the install completes, GitHub sends you back and Maple shows the account and repository scope. Maple discovers repositories and queues a backfill for each. Each row moves from **Queued** to **Syncing** to **Synced**.

#### If the app is already installed

Click **Connect GitHub** as usual. After you authorize Maple, it lists the accounts that have the app installed and that you administer: the personal account you own, or organizations you are an owner of. Pick one to connect it to this Maple organization. Maple keeps the installation's existing repository selection; you do not need to reinstall the app. To add an account that does not have the app yet, click **Install on another GitHub account**.

If Maple cannot confirm you own an organization, GitHub has not shared organization roles with the app yet. An owner of that organization approves the app's pending permission request (organization **Settings → GitHub Apps → Review request**), then you connect again.

Maple shows **Discovering repositories** until the sync worker finishes listing them, including while GitHub asks it to wait before retrying. A completed discovery with no repositories shows that no repositories were granted. A failed discovery shows its error and lets you reconnect to retry.

### 2. Pick a tracked branch per repository

Each repository tracks one branch. It starts as the repository's default branch, and Maple syncs commits only from that branch. Use the **Tracked branch** selector on a repository row to change it.

Changing the tracked branch is destructive. Maple deletes the repository's synced commits and re-syncs the last 90 days from the new branch. The app asks you to confirm before it applies the change.

## How syncing works

- **90-day backfill** on connect and whenever you change the tracked branch.
- **Webhooks** deliver pushes to a tracked branch as they happen. Force-pushes are reconciled. Repositories added to or removed from the installation, and a suspended app, are picked up automatically.
- **A scheduled reconcile** runs every 12 hours for every installation, so a missed webhook does not leave gaps.

## CI traces

Maple receives GitHub's `workflow_run` and `workflow_job` webhooks for the repositories the app can see and writes one trace per run attempt. A re-run gets its own trace.

- **Spans:**
    - The run is a `SERVER` span named `RUN <workflow>` (for example `RUN CI`), from when it started to when it finished.
    - A job that waited a second or more for a runner spans from when it was queued to when it finished, with a `Waiting for a runner` child span for that wait. Otherwise the job span starts when the runner picked the job up. A job that never started has no length. The wait is always on the job span as `maple.cicd.queue_duration_ms`.
    - Each step is a span inside its job, named without the commit a pinned action points at (`Run actions/checkout`, not `Run actions/checkout@3d3c42e…`). Steps that never ran are left out.
- **Status:** failed and timed-out runs, jobs and steps are `Error` with `error.type` set, passing ones are `Ok`, and canceled or skipped ones carry no status.
- **Failure reasons:** for a failed job, Maple reads the annotations GitHub recorded on it (test failures, compiler errors). The most specific one becomes the job span's status message and `maple.cicd.failure.reason`. Up to 20 of them, failures first, are `cicd.annotation` events on the job span with `code.file.path` and `code.line.number`.
- **Attributes:** spans follow the OpenTelemetry CI/CD conventions (`cicd.pipeline.name`, `cicd.pipeline.run.id`, `cicd.pipeline.action.name`, `cicd.pipeline.result`, `cicd.pipeline.task.name`, `cicd.pipeline.task.run.id`, `cicd.pipeline.task.run.result`, `cicd.pipeline.task.run.url.full`, `cicd.worker.name`) plus `vcs.ref.head.name`, `vcs.ref.head.revision` and `vcs.change.id` (the pull request number). Jobs and steps are both tasks. A step's URL links to its line in the job log. The resource carries `vcs.repository.name`, `vcs.owner.name` and `vcs.repository.url.full`, so you can filter CI traces by repository.

CI traces and logs are on by default. CI spans and logs are ingested like any other telemetry and count toward your usage. To stop both, an admin or engineer turns off **CI traces and logs** on the GitHub source in **Sources**. Runs that finish while the switch is off are not recorded.

## CI logs

Maple also downloads each finished job's log from GitHub and writes every line as a log record under the `github-actions` service. Nothing runs inside your workflows: the app's existing **Actions: Read** permission covers the download.

- **Linked to steps:** each record carries the job's trace id and the span id of the step that was running when the line was written, so a step's output shows up with that step in the trace view. Lines from before the first step belong to the job span.
- **Timestamps** come from the runner's own per-line stamps. A line without one, such as the rest of a multi-line message, takes the stamp of the line before it.
- **Severity:** `##[error]` lines (including `::error::` workflow commands) are `ERROR`, `##[warning]` lines are `WARN`, `##[debug]` lines are `DEBUG`, and everything else is `INFO`. The runner's markers and color codes are removed from the text, and blank lines are dropped.
- **Attributes:** `cicd.pipeline.name`, `cicd.pipeline.run.id`, `cicd.pipeline.task.name` and `cicd.pipeline.task.run.id` (the same as on the step span, or the job's for job-level lines), `maple.cicd.step.number`, `maple.cicd.job.name`, `vcs.ref.head.name`, and `vcs.ref.head.revision`.
- **Size:** Maple keeps the first 5 MB of a job's log and cuts lines longer than 8,000 characters. A cut log ends with a `WARN` record that links to the full log on GitHub.
- **Secrets:** GitHub masks registered secrets as `***` before Maple reads the log. Values a job prints that were never registered as secrets are kept as written.

Logs arrive a few seconds after their job's spans, since GitHub publishes a log shortly after the job finishes.

## Audit log

Maple writes GitHub events to **Security → Audit log** under the GitHub platform, one entry per webhook delivery. Each entry names who acted (the GitHub user or bot), what changed and the organization or account it belongs to.

Events are grouped into categories, each with its own switch under **Audit log** on the GitHub source in **Sources**. The action names in parentheses under **Events and actions** are what an audit log detection matches. A detection on an action also counts its sub-actions, so `push.forced` alerts on every force push while `push.forced.default_branch` alerts only on the default branch.

| Category                          | On by default | Events and actions                                                                                                                             | Needs                                                                                                     |
| --------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Members and teams                 | Yes           | People invited, added or removed, role and team changes, blocked users (`organization.*`, `member.*`, `membership.*`, `team.*`, `org_block.*`) | Members: Read                                                                                             |
| Repositories and app access       | Yes           | Repositories created, deleted, renamed, transferred, archived or made public; the Maple app installed or given repositories                    | None                                                                                                      |
| Branch protections and rulesets   | Yes           | Branch protection rules and rulesets changed (`branch_protection_rule.*`, `repository_ruleset.*`)                                              | Administration: Read                                                                                      |
| Deploy keys and access tokens     | Yes           | Deploy keys added or removed; fine-grained token requests (`deploy_key.*`, `personal_access_token_request.*`)                                  | Deployments: Read for deploy keys; Personal access token requests (organization): Read for token requests |
| Code security settings            | Yes           | Secret scanning, push protection, Dependabot or code scanning turned on or off (`security_and_analysis.changed`)                               | Administration: Read                                                                                      |
| Force pushes                      | Yes           | A push that rewrote a branch's or tag's history, with the commits before and after (`push.forced`, see below)                                  | None                                                                                                      |
| Refused pushes                    | Yes           | Pushes a ruleset refused, such as a force push or an unsigned commit to a protected branch (`rule_suite.failed`), read every 15 minutes        | Administration: Read                                                                                      |
| Branch and tag deletions          | Yes           | `delete.branch`, `delete.tag`                                                                                                                  | None                                                                                                      |
| Branch and tag creations          | No            | `create.branch`, `create.tag`                                                                                                                  | None                                                                                                      |
| Pull request merges and approvals | No            | `pull_request.merged`, `pull_request_review.approved`, `pull_request_review.dismissed`                                                         | None                                                                                                      |
| Releases                          | No            | `release.published`, `.unpublished`, `.edited`, `.deleted`                                                                                     | None                                                                                                      |
| Forks                             | No            | `fork.created`                                                                                                                                 | None                                                                                                      |
| Deployments                       | No            | `deployment.created`, a status by its outcome (`deployment_status.failure`), environment approvals (`deployment_review.approved`)              | Deployments: Read                                                                                         |
| Security alerts                   | No            | Secret scanning, code scanning and Dependabot alerts and repository security advisories (`secret_scanning_alert.created`, ...)                 | Secret scanning alerts, Code scanning alerts, Dependabot alerts, Repository security advisories: Read     |

- **Force pushes:** a force push to the repository's default branch is `push.forced.default_branch`. A force push to a branch with an open pull request that someone else opened is `push.forced.non_author`, and its entry names that pull request. Every other force push is `push.forced`. The **Detections** page has a template for each of the first two.

    For `push.forced.non_author`, Maple asks GitHub for the branch's pull requests when the push arrives. If GitHub does not answer, the entry stays `push.forced`. A rebase someone does for the author with **Update branch**, or a bot that pushes to a person's pull request, counts too. Only branches in the same repository are checked: a push to a fork's branch never reaches the upstream repository's webhooks.

- **Refused pushes:** a push a ruleset refuses never reaches the repository, so GitHub sends no webhook for it. Maple reads each repository's rule insights every 15 minutes instead and writes every refusal as `rule_suite.failed` with the outcome **Denied**. The entry names who pushed, the branch and the rules that failed (for example `non_fast_forward` for a force push, `required_signatures` for an unsigned commit). The **Detections** page has a template for refused pushes.

    Reading rule insights needs **Administration: Read**. Only rulesets are covered: a push that classic branch protection refuses leaves no record GitHub shares. GitHub keeps rule insights for public repositories, and for private ones on paid plans.

- **Permissions:** until an owner accepts a permission the Maple app asks for (organization **Settings → GitHub Apps → Review request**), the events that need it do not arrive. Maple never changes repository settings.
- **Time:** GitHub's webhooks carry no event time, so an entry's time is when GitHub sent it, normally seconds before Maple receives it.
- **Not covered:** sign-ins, Actions settings and other events GitHub records only in its own audit log, which GitHub offers on Enterprise Cloud. Ordinary pushes, pull request activity other than merges and approvals, and CI runs stay out.

The audit log is on by default. To stop it, an admin or engineer turns off **Audit log** on the GitHub source. To stop one category, an admin or engineer turns off its switch under **Audit log**. Events that happen while a switch is off are not recorded, and turning it back on does not fill the gap. Entries already in the audit log stay.

## Verify

1. On the GitHub source in **Sources**, every repository row reads **Synced** with a recent sync time. The page polls while backfills run, so you do not need to reload.
2. Deploy a service that sets `vcs.ref.head.revision` to the commit SHA it was built from. See [OpenTelemetry conventions](/docs/concepts/otel-conventions).
3. Open a trace from that service. The short SHA in the trace header shows the commit author and message on hover.

## Managing the connection

- **Refresh** reloads repository status.
- **Edit data** (or **Change repos on GitHub** during setup) reopens the GitHub App install screen so you can add or remove repositories.
- **Needs attention** lists repositories whose access was removed on GitHub. Their commit history is kept. Re-enable them in the [GitHub App settings](https://github.com/settings/installations) to resume syncing, or click **Delete** to remove the repository and its synced commits from Maple.
- **Disconnect** removes the app connection and permanently deletes all synced repositories and their commit history from Maple. Reconnecting later re-syncs from scratch.

## Troubleshooting

- **A repository shows Sync failed.** Click **Refresh**. Failed backfills are retried automatically. The row shows the underlying error, most often a GitHub rate limit (retried once the limit resets) or revoked access.
- **No repositories appear after connecting.** Discovery and the first backfill run in the background. The page polls and fills in as they complete.
- **Commits don't show up for a repository.** Confirm the tracked branch is the one your commits land on. Only the tracked branch is synced.
- **Traces show a SHA without a hover card.** The SHA must be a full 40-character commit on a synced tracked branch within the synced history.
- **No CI traces appear.** Traces are written when a run or job finishes, so a run in progress has none yet. Check that **CI traces and logs** is on for the GitHub source in **Sources**. If finished runs are still missing, open the [GitHub App settings](https://github.com/settings/installations) and accept any pending permission request from the Maple app.
- **CI traces appear but no CI logs.** A job whose steps never ran has no log to send, and a log GitHub takes too long to serve is skipped.

## Next steps

- [OpenTelemetry conventions](/docs/concepts/otel-conventions): the `vcs.*` resource attributes Maple reads.
- [MCP server](/docs/reference/mcp): connect an assistant to your telemetry.
- [Traces](/docs/explore/traces): where commit context appears.
