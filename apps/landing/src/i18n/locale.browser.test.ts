import { afterEach, expect, it } from "vitest"
import { getLocale } from "./locale"

const original = window.location.href
afterEach(() => window.history.replaceState(null, "", original))

it.each([
	["/ja/pricing/", "ja"],
	["/ko", "ko"],
	["/pricing/", "en"],
	["/japan/", "en"],
])("reads the locale of %s from the first segment", (path, locale) => {
	window.history.replaceState(null, "", path)
	expect(getLocale()).toBe(locale)
})
