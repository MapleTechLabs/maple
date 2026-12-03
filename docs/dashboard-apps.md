# Another app on the dashboard's pages

The dashboard (`apps/web`) can be built as a different app that shows only some of its pages,
under its own name and sidebar, against the same API. Two seams make that possible.

## The page list

`startNativeRoot(container, entries)` (`src/native/root/Root.ts`) mounts the root over a list of
pages. Maple passes every page (`src/native/root/registry.ts`). Another app passes its own list:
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

Keep the app's own module to plain data and leaf imports (routes, icons, `effect`): the shell and
`platform/clerk.ts` import it while they load, so importing them back from it is a cycle.

The root, shell and palette import `@/app` by that name, so another app's Vite config replaces it:

```ts
resolve: {
	tsconfigPaths: true,
	alias: [{ find: /^@\/app$/, replacement: fileURLToPath(new URL("src/app.ts", import.meta.url)) }],
},
```

Its own `index.html` and entry module call `startNativeRoot` with its page list, so Maple's other
pages stay out of its bundle. The `app-swap` Vitest project (`apps/web/vitest.config.ts`) runs
`src/app-swap/*.test.ts` with `@/app` replaced the same way; add a case there when the definition
gains a field.
