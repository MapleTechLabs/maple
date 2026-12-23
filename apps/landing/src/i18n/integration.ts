import type { AstroIntegration } from "astro"
import { Array as Arr } from "effect"
import { catalogUrl, writeMessages } from "./generate.ts"
import { locales } from "./locale.ts"

/** Generates the messages for `astro dev`, `build` and `sync`; editing a catalog restarts dev. */
export const messages = (): AstroIntegration => ({
	name: "maple:messages",
	hooks: {
		"astro:config:setup": ({ addWatchFile }) => {
			writeMessages()
			Arr.forEach(locales, (locale) => addWatchFile(catalogUrl(locale)))
		},
	},
})
