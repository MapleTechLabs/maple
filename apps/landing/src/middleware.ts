import { AsyncLocalStorage } from "node:async_hooks"
import { defineMiddleware } from "astro:middleware"
import { withShotSources } from "./lib/shot-sources"
import { baseLocale, isLocale, overwriteServerAsyncLocalStorage } from "./paraglide/runtime.js"
import type { ParaglideAsyncLocalStorage } from "./paraglide/runtime.js"

type LocaleStore = NonNullable<ReturnType<ParaglideAsyncLocalStorage["getStore"]>>

/**
 * Scopes the paraglide locale to the page being rendered. Astro renders pages
 * concurrently, so the locale must live in AsyncLocalStorage rather than a
 * module-level variable — a bare `setLocale` would bleed across pages.
 */
const localeStorage = new AsyncLocalStorage<LocaleStore>()

overwriteServerAsyncLocalStorage({
	getStore: () => localeStorage.getStore(),
	// The generated runtime types `callback` as `any`; the type parameter keeps it typed.
	run: <T>(store: LocaleStore, callback: () => T): T => localeStorage.run(store, callback),
})

export const onRequest = defineMiddleware(async (context, next) => {
	const locale = isLocale(context.currentLocale) ? context.currentLocale : baseLocale
	const response = await localeStorage.run({ locale }, () => next())
	if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response
	// Every page is prerendered: this runs once per page at build, never per visit.
	return new Response(withShotSources(await response.text()), response)
})
