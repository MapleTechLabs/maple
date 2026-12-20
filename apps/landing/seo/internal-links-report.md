# Maple search baseline

20 December 2026 · Static build compared with `ed17b66fa2`

The new [alternatives finder](../src/pages/alternatives/index.astro) lets a team replacing several tools find candidates covered in every selected guide. The [use cases index](../src/components/page/UseCasesIndex.astro) gives engineers a first check for each incident and a link to the investigation. It ships in English, Japanese and Korean. Both indexes have an English Markdown version.

## Which pages gained links?

Counts are distinct source pages in the built sitemap. Links in headers, navigation and footers, including breadcrumbs, are excluded. Search phrases describe the intended reader question. Search Console and traffic data were unavailable, so volume, positions and signups are unverified.

| Search phrase | Target | Before | After | New sources |
| --- | --- | ---: | ---: | --- |
| Observability tool alternatives | `/alternatives/` | — | 3 | Comparisons, migration checklist, open-source tools |
| Observability use cases | `/use-cases/` | — | 3 | Observability, incident response, APM |
| Compare observability platforms | `/compare/` | 0 | 3 | Alternatives, migration checklist, open-source tools |
| Maple observability features | `/features/` | 0 | 3 | Observability, Collector, APM |
| OpenTelemetry AI agent sessions | `/features/agent-sessions/` | 2 | 5 | Agent sessions, agent tracing and AI agent setup docs |
| API performance monitoring | `/use-cases/api-performance/` | 11 | 13 | API latency and use cases |

The Japanese and Korean indexes each have links from their three walkthroughs’ breadcrumbs and the localized footer. They have no body links yet. English-only guides link to English pages.

## What to verify after deployment

1. Inspect the new URLs in Search Console. Check the selected canonical and whether Google has crawled each locale.
2. Compare clicks for the two new English indexes with clicks for the existing vendor and incident pages. Look for queries where both pages compete for the same intent.
3. Check how often visitors continue from the finder to a vendor section, the migration checklist or the pricing calculator before starting a trial.

## Reproduce the crawl

Run from the repository root after installing dependencies.

```sh
bun run --cwd packages/browser build
bun run --cwd apps/landing build
bun run --cwd apps/landing check:seo
bun run --cwd apps/landing check:seo --json > /tmp/maple-link-graph.json
```

The sitemap grew from 399 to 403 pages. All 403 were reachable in at most three clicks from home. The check reads the generated HTML, JSON-LD and links in `llms.txt`. It does not check production HTTP responses or search engine indexing.
