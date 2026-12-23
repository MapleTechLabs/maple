import { Array as Arr } from "effect"

/** In the order the generated messages list their translations. */
export const locales = ["en", "ja", "ko"] as const
export type Locale = (typeof locales)[number]
export const baseLocale: Locale = "en"

export const isLocale = (value: unknown): value is Locale => Arr.some(locales, (locale) => locale === value)

let renderedLocale = (): Locale | undefined => undefined

/** Set by the middleware, so this module stays free of `node:async_hooks` in the browser. */
export const readRenderedLocaleFrom = (read: () => Locale | undefined): void => {
	renderedLocale = read
}

/** The page being rendered's locale on the server, the URL's first segment in the browser. */
export const getLocale = (): Locale => {
	const rendered = renderedLocale()
	if (rendered !== undefined) return rendered
	const segment = typeof window === "undefined" ? undefined : window.location.pathname.split("/")[1]
	return isLocale(segment) ? segment : baseLocale
}
