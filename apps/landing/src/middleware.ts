import { AsyncLocalStorage } from "node:async_hooks"
import { defineMiddleware } from "astro:middleware"
import { withShotSources } from "./lib/shot-sources"
import { baseLocale, isLocale, type Locale, readRenderedLocaleFrom } from "./i18n/locale"

/**
 * Scopes the message locale to the page being rendered. Astro renders pages
 * concurrently, so the locale must live in AsyncLocalStorage rather than a
 * module-level variable — it would bleed across pages.
 */
const localeStorage = new AsyncLocalStorage<Locale>()

readRenderedLocaleFrom(() => localeStorage.getStore())

export const onRequest = defineMiddleware(async (context, next) => {
	const locale = isLocale(context.currentLocale) ? context.currentLocale : baseLocale
	const response = await localeStorage.run(locale, () => next())
	if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response
	// Every page is prerendered: this runs once per page at build, never per visit.
	return new Response(withShotSources(await response.text()), response)
})
