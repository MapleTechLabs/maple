---
title: "Web analytics"
description: "Track visitors, sessions, page views, referrers, custom events, AI crawler traffic, and Google Search Console data in Maple using @maple-dev/browser."
group: "Product Events"
order: 4
---

**Web analytics** shows who visited your sites, which pages they read, and where they came from. It reads the sessions, page views, and `track()` events emitted by the Maple browser SDK (`@maple-dev/browser`)—no separate analytics script required. Session replay does not need to be turned on: setting `replay: { enabled: false }` still records page views, sessions, and `track()` events for Web analytics.

> **One SDK, three capabilities:** `@maple-dev/browser` powers [Frontend tracing](/docs/frontend) (route/loader spans and SSR trace joining), [Session replays](/docs/session-replay/replays), and **Web analytics**. See the [Browser SDK reference](/docs/session-replay/browser-sdk) for every option.

## Prerequisites

The [Browser SDK](/docs/session-replay/browser-sdk) (`@maple-dev/browser`), or the browser entry point of `@maple-dev/effect-sdk`, initialized on every site you want to measure. Server-side product events from spans or `POST /v1/events` do not appear on this page. Query them with a dashboard chart instead.

## What the page shows

The page has three tabs: **Overview**, described below, **AI traffic** and **Search**. It opens on the last 7 days. The time range picker, the filters and the **Replays** button (which opens the same window on the Replays page) are in the header.

<figure class="shot">
  <img src="/screenshots/docs/web-analytics-01-overview.webp" alt="The Web Analytics page over the last 7 days: a live visitors badge, a note that 17% of sessions were bots and are excluded, eight headline metric tiles with sparklines, and a unique visitors and page views chart." loading="lazy" />
  <figcaption>Web analytics over the last 7 days. Bot sessions are excluded from every number.</figcaption>
</figure>

### Live visitors

The badge left of the time range counts visitors active in the last few minutes. It ignores the selected range and refreshes every 15 seconds.

### Headline metrics

| Metric          | What it counts                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------- |
| Unique visitors | Distinct browsers, by visitor id. If some sessions have no visitor id, the tile says what share do. |
| Sessions        | Browser sessions in the window.                                                                     |
| Page views      | Page views across every session.                                                                    |
| Pages / session | Page views divided by sessions.                                                                     |
| Bounce rate     | Share of sessions that bounced, over sessions that report a visitor id.                             |
| Avg. session    | Average duration of sessions that ended.                                                            |
| New visitors    | Sessions that were a visitor's first ever.                                                          |
| Returning       | Sessions from visitors seen before this window.                                                     |

Pick a metric to chart it over the window.

### Breakdowns

Five cards break the traffic down, each with its own tabs. Click any row to filter the whole page by it.

- **Referrers**, **UTM source**, **Medium** and **Campaign**: where visitors came from.
- **Pages**, **Entries** and **Exits**: what they read, and where sessions started and ended.
- **Devices**, **Browsers** and **OS**.
- **Countries**, **Languages** and **Sites**.
- **Events**: custom events from `track()`, with the number of sessions that fired each.

**Sites** lists each host that sends data, so one organization can measure a marketing site and an app side by side. With more than one site, **Pages** shows each page's site icon.

### Filters

The sidebar filters by **Traffic**, **Site**, **Page**, **Event**, **Referrer**, **UTM source**, **UTM medium**, **UTM campaign**, **Visitor** (**New** or **Returning**), **Country** and **Language**. Active filters show as chips under the page title. **Clear all** removes them and keeps the time range.

**Traffic** chooses **Humans**, **Bots** or both. Only **Humans** is checked when the page opens. When more than 5% of recorded sessions in the window came from crawlers or automated browsers, a notice says how many and whether they are counted. The notice only covers bots that ran the browser SDK. Fetchers that do not run JavaScript never create a session.

When the **Event** filter names an event that annotated spans also produce, a **Traces behind** panel lists sample traces for it. See [Product events from traces](/docs/product-events/from-traces).

### AI traffic

**AI visits** counts sessions referred by ChatGPT, Claude, Perplexity and other assistants, from the browser SDK. **AI crawlers** lists the crawlers that fetched your pages, and **What AI crawlers read** lists the pages they were served. Crawlers do not run JavaScript, so their fetches come from your server's traces: HTTP server spans with the crawler's user agent. Crawls follow only the site and page filters.

### Search

**Search** shows Google Search Console data next to your sessions. Click **Connect Search Console** and choose the properties to import. Google reports with a delay of 2 to 3 days.

- Four tiles give **Clicks**, **Impressions**, **CTR** and **Avg position**. Pick one to chart it by day.
- **Queries** lists what people searched.
- **Pages** lists the pages they found, with the **Sessions** that started on each, its **Bounce** rate and, with an **Event** filter, **Conversions**.

Sort either table by a column, type to filter it, or open it larger with **Expand table**. Only the **Event** filter applies on this tab.

## What each part needs

| To see                                                 | You need                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sessions, page views, pages, devices                   | The browser SDK initialized on the page.                                                                                                                                                                                                                                                                                                                                                                                            |
| Unique, new and returning visitors, bounce rate        | The persistent visitor id. It is on by default. It is off when `privacy.persistVisitorId` is `false`, when `privacy.persistence` is `"memory"`, when consent is required and not granted, or when the browser sends Global Privacy Control. With `privacy.persistence: "cookieless"` the ingest gateway derives a visitor id that changes every UTC day, so unique visitors count within a day and new vs returning is unavailable. |
| One visitor across `example.com` and `app.example.com` | `privacy.crossSubdomainCookie` left on (the default) and the SDK on both sites.                                                                                                                                                                                                                                                                                                                                                     |
| Events                                                 | `MapleBrowser.track(name, props)` calls.                                                                                                                                                                                                                                                                                                                                                                                            |
| UTM source, medium and campaign                        | `utm_source`, `utm_medium` and `utm_campaign` on the landing URL.                                                                                                                                                                                                                                                                                                                                                                   |
| Countries                                              | Country is resolved at the ingest gateway from the client IP. When it is not available the tab says so, and it is never backfilled.                                                                                                                                                                                                                                                                                                 |
| AI crawlers and what they read                         | Backend OpenTelemetry HTTP server spans carrying the crawler's `user_agent.original` ([Instrument your application](/docs/instrumentation)).                                                                                                                                                                                                                                                                                        |
| Search (queries, clicks, impressions)                  | Google Search Console connected via **Connect Search Console** on the **Search** tab.                                                                                                                                                                                                                                                                                                                                               |

See [Browser SDK privacy, consent & masking](/docs/session-replay/privacy-and-consent) for how the SDK handles consent, cookieless mode, and privacy signals.

## Verify

Open your site in a browser with the SDK installed, visit two pages, then open **Web analytics**. Within a minute, the live badge counts you, **Page views** includes your two pages, and both pages are listed under **Pages**.

## Troubleshooting

- **Page views appear but Unique visitors is 0.** No session carried a visitor id. Check `privacy.persistVisitorId`, consent, and Global Privacy Control.
- **Numbers lower than another analytics tool.** Bots are excluded by default, and sessions only start once the SDK runs. Check the **Traffic** filter and the bot notice.
- **Countries is empty.** Country is resolved from the request IP at ingest (and is not backfilled for older traffic). If you proxy SDK traffic through your own server, make sure client IP headers are forwarded and not stripped.

## Next steps

- [Browser SDK](/docs/session-replay/browser-sdk): full configuration, privacy, and consent options.
- [Frontend tracing](/docs/frontend): trace route navigations, data loaders, and SSR renders.
- [Replays](/docs/session-replay/replays): watch recorded sessions linked to traces.
- [Funnels](/docs/product-events/funnels): measure conversion and drop-off across events.
- [Product events](/docs/product-events/overview): send custom events from browser, traces, or backends.
