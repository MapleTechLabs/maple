---
title: "GitHub pull request AI code review"
description: "Enable Maple AI code review on GitHub pull requests to catch issues with production telemetry context, enforce telemetry contracts, and chat via @maple."
group: "Code Review"
order: 1
navLabel: "Code review"
---

Maple reviews pull requests on GitHub. Each review reads the diff next to the production telemetry behind the changed code: the traffic of the operations it touches, open errors in those files, and the alerts and dashboards that read its spans and metrics. Findings come back on the pull request before you merge, and Maple checks production again after the change ships.

On a public repository, anyone can read what the review posts. So the review gets no telemetry tools there and sees only counts: calls a day per changed file, error occurrences, and how many alerts or dashboards read a name the diff removes. Apart from names the diff itself removes, the review names no service, span, error, alert or dashboard.

Reviews run through the [GitHub integration](/docs/integrations/github). Connect GitHub first.

## Turn reviews on

1. Open **Review & CI → Settings**. Every repository the Maple GitHub App can see is listed.
2. Switch **Review status** to **Reviewed** on each repository you want reviewed. Reviews are off for every repository until you turn them on.
3. Push to an open pull request in that repository. The review starts on the push.

To review a repository that is not listed, click **Manage GitHub access** and grant the app access to it.

## What lands on the pull request

Every push to a reviewed pull request gets a review of its head commit:

- **A summary comment** with a confidence score (1–10) and its reason, every finding, and the deploy steps found in the diff. The summaries of earlier pushes are folded away as outdated, so the pull request shows one review.
- **An inline review** with a comment on the line of each finding. A finding with an exact fix carries a GitHub suggestion you apply in one click.
- **A check run** on the head commit, which also lists what the review checked, the production traffic of the changed code and the telemetry it adds or removes.

Each finding has a severity (`critical`, `warn` or `info`) and a lens: correctness, security, performance, observability, convention, tests or maintainability. A finding keeps its handle (`F3`) across pushes. When a later push fixes it, the review marks it resolved.

A finding reads in the same order everywhere it appears:

- **Severity, lens and traffic.** When the file serves operations Maple has traced, the finding says how many calls a day they get in production.
- **The defect**, as a one-line claim, then what goes wrong and what the user sees.
- **Trace the failure**, for a defect that spans several lines: each step in execution order, linked to its line, ending where it goes wrong.
- **The fix**, as a sentence, a sketch or a suggestion you can apply.
- **A prompt** to paste into a coding agent.

### Before merge

The review lists the steps a change needs outside the code as a checklist: secrets, environment variables, migrations, warehouse schema changes, infrastructure and manual steps. Tick them on the comment as you do them. If you merge with a step unticked, Maple reminds you on the pull request.

### Telemetry contracts

The review flags a change that removes a span, attribute or metric name that an alert or dashboard reads. By default this is a finding. Turn on **Fail the check on broken telemetry** to fail the check run when the review cannot show the name is still emitted.

### After merge

When a reviewed pull request merges, Maple waits for the deploy that carries it, then compares an hour of traffic on each side of the deploy. It comments on the pull request with the deploy, the operations its files touch, new errors, and whether the errors the review linked to its files stopped. The first look is 15 minutes after the merge. Maple keeps looking for a deploy for 48 hours. Turn this off with **Check production after merge**.

### Approval

Turn on **Approve low-risk pull requests** and the review approves a pull request on GitHub when it is safe to merge without a person reading it. Only an organization admin can turn it on, and only an admin can change the instructions, lenses or ignored paths while it is on. Engineers can turn it off.

The approval is a real GitHub review. It counts toward the approvals a branch requires, including on the author's own pull request, so with one required approval a low-risk change can merge with no person having read it. It never satisfies a `CODEOWNERS` review.

Every condition below must hold before Maple approves a pull request:

| Category | Required conditions |
| --- | --- |
| **Diff completeness & size** | Review read the whole diff (not incremental) and finished; every changed file has a readable text patch (no binaries, ignored paths, generated files, tooling, lockfiles, or non-text files under `docs/`); no file patch exceeds 1,500 lines / 60,000 chars; PR changes ≤ 500 total files, and ≤ 25 reviewed files / ≤ 400 changed lines. |
| **Sensitive paths (always blocked)** | Must not touch CI/deploy config (`.github/`, `Dockerfile`, compose, Terraform, `wrangler`), `CODEOWNERS`, lockfiles or dependency manifests (`package.json`), database migrations / `.sql` files, auth/secret paths (`auth`, `oauth`, `secrets`, `credentials`, `tokens`, `permissions`, `.env*`), or reviewer instructions (`CLAUDE.md`, `AGENTS.md`, `.maple/`). |
| **Findings, risk & confidence** | Clean reviewer verdict; confidence **9 or higher** (on the 1–10 scale); risk rated **low** (auth, tenancy, migrations, billing, and concurrency are never low); tests assessed as covering the change or unnecessary; no open `warn` or `critical` findings (`info` findings are fine); no `warn`/`critical` ever dismissed, suppressed by lenses/feedback, re-raised after human close, or closed by the PR author / non-push user; no unticked before-merge steps (or steps ticked by the PR author); no broken telemetry contract. |
| **PR & branch state** | PR is open, not a draft, targets the repository's default branch, its head still matches the reviewed commit, and the author has push access to the repository. |

Maple dismisses its approval in each of these cases:

- New commits are pushed.
- A later review does not approve.
- A later review of the same commit ends early.
- The pull request is moved to another base branch, since that changes what merges.

Editing the title or description leaves the approval in place. If Maple cannot withdraw an approval, it says so in a comment on the pull request so a person can dismiss it. Turning the rule off leaves existing approvals in place.

> **Protected branches:** GitHub may restrict review dismissal to repository admins or explicitly allowed actors. Also enable **Dismiss stale pull request approvals when new commits are pushed** in your branch protection or ruleset.

Changes to these settings are recorded in the audit log.

## Talk to the reviewer

Mention the reviewer in a comment on the pull request. It reacts with 👀 and replies in the thread.

| Comment                        | What happens                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@maple-review-bot review`     | Reviews the current head now, even when the push limit was reached.                                                                                 |
| `@maple-review-bot fix`        | Commits the fix it proposes to the pull request's branch. Needs write access to the repository. It never pushes to a fork or to the default branch. |
| `@maple-review-bot <question>` | Answers in the thread. Replying on a finding's thread asks about that finding.                                                                      |

Replies on a finding's thread need no mention. Disagree with a finding or explain why the code is right, and the reviewer answers there. If your reason also settles other open findings on the pull request, it dismisses those too and names them. `review` and `fix` always need the mention.

The reviewer stays quiet when a reply without a mention only says thanks or that the finding is fixed, or starts with someone else's handle. After three answers in a thread, mention it to continue.

Across the organization, the reviewer answers up to 100 comments a UTC day. Replies without a mention stop at 80, so the rest is left for mentions.

To dismiss a finding, resolve its thread or reply "won't fix". The reviewer does not raise a dismissed finding again on later pushes.

## Which pull requests are reviewed

A push starts a review unless one of these applies:

- The pull request is a draft. Turn on **Draft pull requests** to review drafts too.
- The author is a bot.
- The repository is public and the author has no push access to it. The review runs once a maintainer approves the pull request's CI. Turn on **Review outside contributors** to review these too.
- The repository reached its **Daily limit** for the UTC day.
- The pull request reached its **Reviews per pull request** limit. Later pushes wait for `@maple-review-bot review`.

A new push while a review runs supersedes it, and the newer head is reviewed.

## Review rules

**Review & CI → Settings** holds the **Default review rules** every repository starts from. Each repository can override any of them under **Repository overrides → Configure**. Only organization admins can change rules.

| Rule                                   | Default              | What it does                                                                                                                                                                |
| -------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Instructions**                       | None                 | Extra rules in plain language, such as "Flag any new endpoint without an auth check." Up to 4,000 characters.                                                               |
| **Ignored paths**                      | None                 | One path prefix or `*.ext` suffix per line. The review never reads matching files.                                                                                          |
| **Lenses**                             | All                  | Findings are only filed under checked lenses.                                                                                                                               |
| **Inline comments**                    | Warning and critical | The lowest severity posted inline: every issue, warning and critical, or critical only. The summary comment lists every finding either way.                                 |
| **Draft pull requests**                | Skip drafts          | Whether drafts are reviewed.                                                                                                                                                |
| **Review outside contributors**        | Off                  | On public repositories, reviews pull requests from people without push access, forks included. One automatic review per pull request, and three per author per UTC day.     |
| **Maple tools**                        | On                   | Lets the reviewer and its replies query your traces, logs, metrics and errors. Off, a review reads only the diff and the code. Always off on public repositories.           |
| **Daily limit per repository**         | No limit             | Reviews a repository may start per UTC day, 1 to 500.                                                                                                                       |
| **Reviews per pull request**           | No limit             | Reviews one pull request may get from pushes, 1 to 50.                                                                                                                      |
| **Learn from feedback**                | Whole organization   | Skips findings like ones your team downvoted or dismissed, learned across the organization, this repository only, or off. Security and critical findings are always posted. |
| **Fail the check on broken telemetry** | Off                  | See [telemetry contracts](#telemetry-contracts).                                                                                                                            |
| **Check production after merge**       | On                   | See [after merge](#after-merge).                                                                                                                                            |
| **Approve low-risk pull requests**     | Off                  | See [approval](#approval).                                                                                                                                                  |

Instructions and ignored paths add up: a repository's own are read after the organization's, so a repository can narrow the defaults but not drop them. The reviewer also reads `CLAUDE.md`, `AGENTS.md` and `.maple/review.md` from the repository.

### Model

Admins pick the **Review model** under **Review & CI → Settings**. Reviews use the organization's model provider from **Settings → AI**: Maple managed models billed on your plan, or your own OpenRouter key.

## Code Review in the dashboard

- **Analytics:** pull requests reviewed, issues caught per day, issues by category, critical issues, the fixed rate (issues a later push resolved), average review time from push to posted review, average time to merge, and the repositories with the most issues.
- **Pull requests:** every reviewed pull request with its outcome, confidence and quality.
- **Issues:** every finding the reviewer posted, filterable by repository, severity, category and state (open, resolved, dismissed).
- **CI:** your GitHub Actions runs as traces. See [CI traces](/docs/integrations/github#ci-traces).

## When a review fails

A review that ends without a report says why on the pull request in one sentence, for example that it ran out of time or that the model provider was unavailable. Ask again with `@maple-review-bot review`. If the reason is the organization's OpenRouter key (rejected or out of credits), an admin fixes it under **Settings → AI** first.
