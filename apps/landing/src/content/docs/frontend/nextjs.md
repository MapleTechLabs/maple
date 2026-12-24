---
title: "Frontend tracing for Next.js"
description: "Add browser tracing to Next.js App Router with @maple-dev/browser: trace navigations, error boundaries, and join pageload spans to SSR server traces."
group: "Frontend"
order: 3
navLabel: "Next.js"
icon: "nextjs"
---

This page sets up `@maple-dev/browser` in a Next.js App Router app: a span for every page load and navigation, named after the route template (`navigate /projects/[id]`), errors from `error.tsx` and `global-error.tsx`, and a first page load that joins the server render's trace. Looking for server-only Next.js tracing (Route Handlers, Server Components, Edge)? Start with [Next.js instrumentation](/docs/guides/instrumentation-nextjs).

It needs Next.js 15.3 or later, for `instrumentation-client.ts`. The examples use a `src/` directory and were tested with Next.js 16.4, `@vercel/otel` 2.3 and `@maple-dev/browser` 0.14.

## Quick setup with a coding agent

Copy this prompt into Claude Code, Codex, Cursor or another agent that can run shell commands. It installs the [maple-frontend-tracing](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-frontend-tracing) skill, which contains every step of this page.

```text
Set up Maple frontend tracing in this project.

Install the skill with `npx skills add MapleTechLabs/maple/skills --skill maple-frontend-tracing -y`, then follow it. This app uses Next.js.

My Maple public ingest key is maple_pk_... and my organization is in the US region.
```

## Install

```bash
npm install @maple-dev/browser @vercel/otel
```

`@vercel/otel` traces the server, so the page load can join its trace. Add this to `package.json` and run `npm install` again:

```json
{
	"overrides": { "@opentelemetry/api": "^1.10.0" }
}
```

Without the override, npm installs an `@opentelemetry/api` that is too old for the browser SDK, and the build fails with `Export logs doesn't exist in target module`.

If `@opentelemetry/api` is also in your `dependencies`, give it the same range, or npm stops with `EOVERRIDE`. The [server guide](/docs/guides/instrumentation-nextjs#install) installs `@opentelemetry/api@~1.9.1`: with the browser SDK in the same app, install `@opentelemetry/api@^1.10.0` instead.

## Initialize the SDK

`instrumentation-client.ts` runs after the HTML loads and before React hydrates. Put it next to `instrumentation.ts`:

```ts
// src/instrumentation-client.ts
import { MapleBrowser } from "@maple-dev/browser"

MapleBrowser.init({
	ingestKey: process.env.NEXT_PUBLIC_MAPLE_INGEST_KEY, // public key, maple_pk_...
	serviceName: "acme-web",
	environment: process.env.NODE_ENV,
	tracing: {
		propagateTraceHeaderCorsUrls: [/^https:\/\/api\.acme\.com\//],
	},
})
```

- Use the public `maple_pk_` key from **Settings → Ingestion**. Next.js inlines `NEXT_PUBLIC_*` variables at build time, so set it where you build. EU organizations add `region: "eu"`.
- `init()` traces `fetch` and `XMLHttpRequest`, and records uncaught errors, Web Vitals and session replay. The [Browser SDK reference](/docs/session-replay/browser-sdk) lists every option.
- Same-origin requests (route handlers, Server Component payloads) always carry `traceparent`. `propagateTraceHeaderCorsUrls` adds APIs on other origins. Each must allow `traceparent` in `Access-Control-Allow-Headers`, or the browser blocks the request. List only your own APIs.

## Trace navigations

Next.js reports when a client navigation starts (`onRouterTransitionStart`), but not when it ends or which route it matched. This file starts the span on that hook and ends it once the new route has rendered, with the route template rebuilt from `useParams()`. Copy it as is:

```tsx
// src/maple-navigation.tsx
"use client"

import { MapleBrowser } from "@maple-dev/browser"
import { useParams, usePathname, useSelectedLayoutSegment } from "next/navigation"
import { useEffect } from "react"

// The path the navigation in flight is going to
let pending: string | undefined

export function startNavigation(path: string) {
	pending = path
	MapleBrowser.startNavigation(path)
}

// Next.js calls this when a client-side navigation starts
export function onRouterTransitionStart(url: string, navigationType: "push" | "replace" | "traverse") {
	const path = new URL(url, location.href).pathname
	// Already on its way there, e.g. a double click
	if (path === pending) return
	// Only the query or hash changed. Back, forward and redirects have already updated location, so they pass.
	if (navigationType !== "traverse" && pending === undefined && path === location.pathname) return
	startNavigation(path)
}

// Ends the navigation once the new route has rendered
export function MapleNavigation() {
	const pathname = usePathname()
	const params = useParams()
	const notFound = useSelectedLayoutSegment() === "/_not-found" // the root not-found.tsx
	useEffect(() => {
		// A redirect renders the old URL first: wait for the final one
		if (pending !== location.pathname) return
		pending = undefined
		MapleBrowser.endNavigation(notFound ? "/_not-found" : routeTemplate(pathname, params))
	}, [pathname, params, notFound])
	return null
}

// `/projects/8f2a` → `/projects/[id]`. Next.js doesn't expose the matched route in the browser.
function routeTemplate(pathname: string, params: Record<string, string | string[] | undefined>): string {
	const segments = pathname.split("/")
	for (const [name, value] of Object.entries(params)) {
		if (value === undefined) continue
		const parts = Array.isArray(value) ? value : [value]
		const at = segments.findLastIndex((_, i) => parts.every((part, j) => segments[i + j] === part))
		if (at > 0) segments.splice(at, parts.length, Array.isArray(value) ? `[...${name}]` : `[${name}]`)
	}
	return segments.join("/")
}
```

Start the page load and export the hook from `instrumentation-client.ts`:

```ts
// src/instrumentation-client.ts
import { MapleBrowser } from "@maple-dev/browser"
import { startNavigation } from "./maple-navigation"

MapleBrowser.init({/* as above */})

// Next.js reports client-side navigations only, so the page load starts here
startNavigation(location.pathname)

export { onRouterTransitionStart } from "./maple-navigation"
```

Render `MapleNavigation` once in the root layout. It needs a `<Suspense>` boundary: with Cache Components on, reading the pathname outside one fails the render.

```tsx
// src/app/layout.tsx
import { Suspense } from "react"
import { MapleNavigation } from "@/maple-navigation"

export default function RootLayout({ children }: { children: React.ReactNode }) {
	return (
		<html lang="en">
			<body>
				{children}
				<Suspense>
					<MapleNavigation />
				</Suspense>
			</body>
		</html>
	)
}
```

## Data loading

Nothing to add. `init()` traces every `fetch` and `XMLHttpRequest` in the browser, and `@vercel/otel` traces Server Components on the server.

- On a client navigation, Next.js fetches the route's payload (`GET /projects/abc?_rsc=…`). That request is its own trace, with the `RSC GET /projects/[id]` server span under it, not under the `navigate` span. Prefetches are separate traces too.
- Optional: wrap related requests in `MapleBrowser.traced` to group them under one named span. Only requests started before the first `await` inside it nest under it, so start them together:

```ts
const [project, members] = await MapleBrowser.traced("load project", () =>
	Promise.all([fetch(`/api/projects/${id}`), fetch(`/api/projects/${id}/members`)]),
)
```

## Report errors

Each `error.tsx` is a React error boundary, so the errors it catches never reach the SDK's global handlers. Report them from an effect:

```tsx
// src/app/error.tsx
"use client"

import { MapleBrowser } from "@maple-dev/browser"
import { useEffect } from "react"

export default function ErrorPage({
	error,
	reset,
}: {
	error: Error & { digest?: string }
	reset: () => void
}) {
	useEffect(() => {
		// A digest means a Server Component threw: Next.js already recorded it on its server span
		if (!error.digest) MapleBrowser.captureException(error)
	}, [error])

	return (
		<main>
			<h2>Something went wrong</h2>
			<button onClick={reset}>Try again</button>
		</main>
	)
}
```

Add the same effect to `global-error.tsx`, which replaces the whole document when the root layout throws.

- A Server Component error reaches the browser with a `digest`. Next.js records the original exception on its server span (`render route (app) /route` on a page load, `RSC GET /route` on a client navigation), so the browser skips it.
- Each error is recorded once. `captureException` skips an error object the SDK already recorded, such as a root layout error the global handler caught in `next dev`.
- A client component that throws on a full page load fails twice: on the server render span and in the browser. Those are two executions of the bug. After a client navigation, only the browser failure happens.
- `global-error.tsx` unmounts `MapleNavigation`, so the navigation that hit the error ends as interrupted.

## Join the page load to the server render

The `pageload` span joins the server's trace when the page carries a `<meta name="traceparent">` tag. Next.js renders one from the trace that `instrumentation.ts` sets up, with its experimental `clientTraceMetadata` option.

Set up the server first: follow [Next.js instrumentation](/docs/guides/instrumentation-nextjs#install) to install the OpenTelemetry server packages and add `src/instrumentation.ts`, which sends traces, logs, and metrics with the private key (`maple_sk_…`) and sets `deployment.environment.name`. Then add the one browser-specific piece: if the server renders with `fetch()` calls to your own APIs on other origins, list them in `instrumentationConfig`, so those calls carry `traceparent` too:

```ts
// src/instrumentation.ts, in the registerOTel() call from the server guide
instrumentationConfig: {
	// Server-side fetch() only sends traceparent to these origins
	fetch: { propagateContextUrls: [/^https:\/\/api\.acme\.com\//] },
},
```

Turn on the meta tag:

```ts
// next.config.ts, in the config object
experimental: {
	clientTraceMetadata: ["traceparent"],
},
```

- A page load of a dynamic or partially prerendered route is one trace: `GET /projects/[id]` at the root, the render and its `fetch` spans (with your API's spans under them), and `pageload /projects/[id]` with its `documentFetch` and `domProcessing` children.
- Static (prerendered) pages get no tag, so their `pageload` starts its own trace. `next dev` renders every page on request, so there every page load joins.
- `propagateContextUrls` lists your APIs on other origins: `@vercel/otel` only propagates to the deployment's own URLs by default.

## Verify

Run `next build` and `next start`, then check in **Traces**:

1. Load a dynamic route: one trace with `GET /projects/[id]` and `pageload /projects/[id]` under it.
2. Click a link: `navigate /projects/[id]` in its own trace, never a span named after the concrete URL.
3. Open `/does-not-exist`: `pageload /_not-found`.
4. Throw in a client component: one error on the **Errors** page.

In `next dev`, Strict Mode runs effects twice, so requests started in an effect are traced twice.

## What the spans look like

- The first route is `pageload /projects/[id]`, every later one `navigate /projects/[id]`, with the concrete path in `url.path`. Catch-all routes are named `[...slug]`.
- Query and hash changes start no span. Back and forward are navigations.
- A navigation started before the previous one ended ends that one with `maple.navigation.interrupted`.
- The span ends when the new route commits. On a route with a `<Suspense>` boundary or `loading.tsx`, that's when the fallback shows, not when the streamed content arrives.
- `redirect()` during a client navigation gives an unnamed `navigate` span for the old path, ended as interrupted, then `navigate /new-route`. A redirect on a page load is an HTTP redirect, so there's one `pageload` for the target.
- A URL that matches no route is `/_not-found`. A `<Link>` to one makes Next.js reload the page: the `navigate` span ends as interrupted, and the new document reports `pageload /_not-found`. `notFound()` in a matched route keeps that route's template.
- Templates are rebuilt from param values, so a static segment with the same value as a param, like `/users/settings/settings` for `/users/[name]/settings`, can be named wrong. An optional catch-all `[[...slug]]` is named `[...slug]`.

## Upload source maps

Without source maps, browser errors show minified stacks, such as `Kc` at `index-Bx81.js:1:48213`. Next.js builds with webpack or Turbopack, not Vite, so use the Maple CLI.

1. Emit browser source maps: set `productionBrowserSourceMaps: true` in `next.config.ts`. Next.js writes each map next to its chunk under `.next/static`.
2. After the build, add debug ids and upload the maps with the [Maple CLI](/docs/reference/cli) 0.6.0 or later:

    ```bash
    maple sourcemaps inject .next/static
    maple sourcemaps upload .next/static --service acme-web
    ```

3. Delete the `.map` files from `.next/static` before you deploy if you do not want them served.

`upload` needs `MAPLE_API_URL` and `MAPLE_API_TOKEN` in CI: the token is an API key with the **Source maps** write scope, from **Settings → Keys**. Set `--service` to the `serviceName` you pass to `init()`. Matching by debug id needs `@maple-dev/browser` 0.17.0 or later. On a host that builds for you, such as Vercel, run the two commands in your `build` script after `next build`, so they run on the files that get deployed. The [Source maps](/docs/errors/source-maps#upload-with-the-cli) page has every flag.

## Troubleshooting

Start in the browser's developer tools. Open the **Network** tab, filter by `maple`, and reload. The SDK posts spans to `https://ingest.maple.dev/v1/traces` (`ingest.eu.maple.dev` for EU organizations), and session data to `/v1/sessionEvents` and `/v1/sessionReplays/…` on the same host. Each should answer `200`.

- **No requests to the ingest host at all.** `init()` did not run in the browser. Check that the file is named `instrumentation-client.ts` and sits next to `instrumentation.ts` (in `src/` if you use one), and that `NEXT_PUBLIC_MAPLE_INGEST_KEY` was set when you built: Next.js inlines it at build time.
- **The requests fail with no status, or show as blocked.** Ad blockers and privacy extensions often block telemetry hosts. Try a private window with extensions off. To keep data from visitors who run a blocker, forward requests through a path on your own domain and set `endpoint` to it in `init()`. The SDK appends `/v1/traces` and the other paths to `endpoint`.
- **The console reports a Content Security Policy violation.** Your `Content-Security-Policy` needs the ingest host in `connect-src`: `connect-src 'self' https://ingest.maple.dev`, or `https://ingest.eu.maple.dev` for an EU organization (or your proxy's origin).
- **The ingest host answers `401`.** The key is wrong, was rolled, or belongs to the other region. EU organizations add `region: "eu"`. Only the public key (`maple_pk_…`) belongs in browser code. A private key (`maple_sk_…`) also authenticates, but anyone can read it from your bundle. If one shipped, regenerate it under **Settings → Ingestion** and use the public key.
- **Browser and backend spans land in separate traces.** Click the API request in the Network tab and check its request headers for `traceparent`. Same-origin requests always carry it. A request to another origin carries it only when its full URL matches an entry in `propagateTraceHeaderCorsUrls`: a string matches as a URL prefix (`"https://api.acme.com"`), a RegExp is tested against the whole URL. A different scheme, subdomain or port is enough to miss. If the request then fails with a CORS error, the API must list `traceparent` in `Access-Control-Allow-Headers`.
- **The page load starts its own trace.** Static (prerendered) pages carry no `traceparent` meta tag, so their `pageload` cannot join a server trace. For dynamic routes, check that `clientTraceMetadata` is on. Server-side `fetch()` calls to APIs on other origins are listed in `propagateContextUrls` in `instrumentation.ts`, not in `propagateTraceHeaderCorsUrls`; see [Join the page load to the server render](#join-the-page-load-to-the-server-render).

## Next steps

- [Frontend tracing overview](/docs/frontend): every framework guide.
- [Browser SDK reference](/docs/session-replay/browser-sdk): sampling, consent, masking, logs and URL redaction.
- [Errors and issues](/docs/errors/overview): how reported errors are grouped into issues.
- [Instrument your application](/docs/instrumentation): backend guides, so browser traces continue into your services.
