# Another app on the dashboard's pages

The dashboard (`apps/web`) can be built as a different app that shows only some of its pages,
under its own name and sidebar, against the same API. Two seams make that possible.

## The page list

`startNativeRoot(container, entries)` (`src/root/Root.ts`) mounts the root over a list of
pages. Maple passes every page (`src/root/registry.ts`). Another app passes its own list:
some of Maple's page modules, plus pages of its own for the same routes (its sign-in or onboarding
screens, for example). A route with no page in the list renders the not-found body, so the app
redirects away from the routes it does not serve.

## The app definition

`@/app` (`src/app.ts`) is a `DashboardApp` (`src/app-definition.ts`):

- `name` ends every tab title.
- `nav` builds the sidebar; the command palette lists the operator's rows, titled per audience, so
  the operator's groups must hold every page a narrower audience sees.
- `redirect` sends a signed-in shell route elsewhere, after the shared redirects. It never sees
  the sign-in, onboarding or plan pages, so it cannot fight the plan gate, and it is dropped when the
  viewer's role or rollouts would send the target straight back. No page mounts on a route it is
  sending away.
- `enabledFeatures` turns rollout features on in this dashboard for every org: its pages, sidebar
  and gates. It is client side only. The API still checks each org's own access, so a feature the
  API gates needs the org to qualify there too (for the security pages, the org's `securityPosture`
  rollout, or a plan carrying the `security_product` feature where the API grants access by plan).

- `isSecurityInSidebar` drops the Security pages' own menu, for an app whose sidebar lists them.
- `plans` says what the app sells: the product whose plans it lists (a `MAPLE_PRODUCTS` id), whether a
  new org starts on the no-card trial, whether the Enterprise card shows, and the cards' feature lines.

Keep the app's own module to plain data and leaf imports (routes, icons, `effect`): the shell and
`platform/clerk.ts` import it while they load, so importing them back from it is a cycle.

The root, shell and palette import `@/app` by that name, so another app's Vite config replaces it:

```ts
resolve: {
	tsconfigPaths: true,
	alias: [{ find: /^@\/app$/, replacement: fileURLToPath(new URL("src/app.ts", import.meta.url)) }],
},
```

`apps/web/vite.config.ts` also needs `magic-string`, `oxc-parser` and `postcss`, which come from
Maple's root `package.json`, not from `apps/web`. An app in another workspace (this repo as a submodule)
lists all three in its own root at the same versions. Without the first two the config fails to load; without `postcss`,
`vite dev` serves a blank page.

Its own `index.html` and entry module call `startNativeRoot` with its page list, so Maple's other
pages stay out of its bundle. The `app-swap` Vitest project (`apps/web/vitest.config.ts`) runs
`src/app-swap/*.test.ts` with `@/app` replaced the same way; add a case there when the definition
gains a field.

## Signing in on its own domain

An app on its own domain (`app.other.dev`) cannot share Maple's sessions directly: the production
auth instance serves sessions on `maple.dev`. The app's build runs as an auth satellite instead.
Sign-in and sign-up always happen on Maple's pages (the primary); the satellite syncs the session
back from there.

### Build env

All three must be set, or the build is a plain dashboard (`src/platform/clerk-satellite.ts`):

| Variable                      | Example                         | Meaning                                                                   |
| ----------------------------- | ------------------------------- | ------------------------------------------------------------------------- |
| `VITE_CLERK_SATELLITE_DOMAIN` | `other.dev`                     | The satellite domain as registered; its Frontend API is `clerk.other.dev` |
| `VITE_CLERK_SIGN_IN_URL`      | `https://app.maple.dev/sign-in` | The primary's sign-in page, absolute                                      |
| `VITE_CLERK_SIGN_UP_URL`      | `https://app.maple.dev/sign-up` | The primary's sign-up page, absolute                                      |

`VITE_CLERK_PUBLISHABLE_KEY` stays the primary instance's key. With these set, clerk-js loads from
`clerk.<domain>` (a development key keeps the instance's own host), its script tag carries
`data-clerk-domain`, and `clerk.load` gets `isSatellite` and the primary's pages. The satellite's
`/sign-in` and `/sign-up` never draw a card: they send the visitor to the primary's page with a
`redirect_url` back (marked `__clerk_synced=false`, so the return syncs the session). Signing out
signs out everywhere and lands on the primary's sign-in, again with a way back.

### On the primary

Maple's sign-in and sign-up accept a `redirect_url` on a configured product's app origin
(`MAPLE_PRODUCTS`, matched on the exact origin) and return there once done, instead of to
`/quick-start`. The new user's org is then created on the satellite, so the API tags it with the
product from the request's `Origin`. While such a `redirect_url` is present, the pages carry the
product's name and mark (`emailMarkUrl`) instead of Maple's. Only then does the page read
`GET /api/auth/products` (public, cached five minutes: each product's `id`, `name`, `appUrl` and
`markUrl`, nothing else), which also feeds the auth provider's `allowedRedirectOrigins`. Maple's
own sign-in reads nothing extra.

### Dashboard steps

1. In the production instance, under Domains, add the satellite domain (`other.dev`).
2. Add the `clerk` CNAME it asks for on the satellite's DNS (`clerk.other.dev`) and wait for it to
   show as verified. A development instance needs no DNS.
3. Add the app to `MAPLE_PRODUCTS` on the API with its exact `appUrl` origin, so the primary
   allows the redirect and names the product.
