---
title: "User tracking, profiles, and retention"
description: "Identify signed-in users across browser and backend telemetry to inspect per-user traces, logs, and errors, plus DAU/WAU/MAU and retention."
group: "Explore"
order: 6
navLabel: "Users"
---

The **Users** page shows how many people use your app and whether they come back, lists everyone your telemetry names, and gives each person a page with their sessions, requests, traces, logs, errors, product events and MCP sessions. It stays empty until your SDKs tell Maple who is signed in.

## Let your coding agent do it

Paste this into Claude Code, Codex or Cursor in your repo:

```text
Identify the signed-in users in my app so they show up on Maple's Users page: maple.dev/skills/identify-users.md
```

The [skill](https://maple.dev/skills/identify-users.md) finds where your app resolves the signed-in user and adds the calls below. The empty Users page has the same prompt behind its **Build with your agent** button.

## What makes a user

A person appears once any of these carry their id:

| Source          | How                                                          |
| --------------- | ------------------------------------------------------------ |
| Browser session | `MapleBrowser.identify()` or `user` in `MapleBrowser.init()` |
| Backend span    | a `user.id` attribute (`enduser.id` is read too)             |
| Log record      | a `user.id` attribute                                        |
| Product event   | `user_id`                                                    |

Use your app's stable user id (database or auth provider id), never an email or a name.

## Browser

Call `MapleBrowser.identify()` after sign-in, and on page load when a session already exists:

```ts
import { MapleBrowser } from "@maple-dev/browser"

MapleBrowser.identify({
	id: user.id,
	email: user.email, // optional
	username: user.username, // optional
	groupId: org.id, // optional: groups the Users page by company or team
	groupName: org.name, // optional
})

// on sign-out
MapleBrowser.identify(null)
```

`groupId` and `groupName` fill the page's **Groups** tab. See [Identifying users](/docs/session-replay/browser-sdk#identifying-users) in the Browser SDK docs for `traits` and the init-time form.

With the Effect SDK, call `identify(user.id)` and `clearIdentity()` from `@maple-dev/effect-sdk/client`.

## Backend

In your auth middleware, once the user is resolved, set the attributes on the request's root server span:

```ts
import { trace } from "@opentelemetry/api"

const span = trace.getActiveSpan()
span?.setAttribute("user.id", user.id)
span?.setAttribute("user.email", user.email) // optional, shown as the user's email
span?.setAttribute("user.name", user.name) // optional, shown as the user's name
```

Any OpenTelemetry SDK works: the key is `user.id` in every language. Put the same attribute on your structured logs so log lines land on the user's page too.

## The tabs

| Tab          | What it shows                                                        |
| ------------ | -------------------------------------------------------------------- |
| **Overview** | How many people were active, how many are new, and whether they stay |
| **People**   | One row per person, with search and filters                          |
| **Groups**   | One row per `groupId`, with its people, errors and requests          |

## Overview

A user is active on a day when a span, a log or a product event carried their id that day. Someone seen only in a session replay is on the **People** tab but not in these numbers. Days, weeks and months are UTC, and a week starts on Monday.

**Day**, **Week** and **Month** at the top set the period for active users, new users, retained users and retention. The page opens on **Day**. Each of those stats is for the last full period. Select one to see its history in the chart below.

| Stat         | What it counts                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Active users | Everyone active in the period. The chart splits them into new, reactivated and retained, with the ones who left below the line |
| New users    | People first seen in the period                                                                                                |
| Retained     | Of the people active in the period before, the share active again                                                              |
| Stickiness   | Average daily active users over 7 days, as a share of monthly active users                                                     |

Weeks and months are compared with the one before, and days with the same day a week earlier. Stickiness ignores the period: it is always read on the last full day and compared with a week earlier.

Under the chart:

- **Retention** groups users by when they were first seen, with the share active again in each period after.
- **Days active** shows how many of the last 28 days each active user showed up on.

A user is **new** the first time Maple ever saw them, as far back as the data is kept (a year), not the first time in the selected range. **Retained** means active in a period and the one before, **reactivated** means back after a gap, and **churned** means active in the period before and not in this one. A period still running is drawn faded, and left out of the retention average.

An org with millions of users is counted from a fixed share of them, each with all of their days, and every count is scaled up from that share. The page says so above the chart ("Estimated from 1 in 8 users"). Rates such as retention and stickiness are unaffected.

Use the **Namespace** and **Service** filters to look at one app. A service filter counts only activity that names the service: spans, logs and server-side events. Events sent straight from a browser name no service, so they count only when no filter is set.

## Check it

Sign in to your app, click around, and open **Users**. The person shows up within a minute. If the page is still empty, widen the time range, then open one of your traces and check that the root span carries `user.id`.

## Next steps

- [Browser SDK](/docs/session-replay/browser-sdk#identifying-users): pass user identity and traits from the browser.
- [Product events](/docs/product-events/overview): track user actions and build conversion funnels.
- [OpenTelemetry conventions](/docs/concepts/otel-conventions#user-identity): standard user identity attributes.
