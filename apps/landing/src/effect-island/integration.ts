import { fileURLToPath } from "node:url"
import type { AstroIntegration } from "astro"

/** Renders `makeIsland` Effect UI modules in `.astro` files and hydrates them under `client:*` directives. */
export const effectIslands = (): AstroIntegration => ({
	name: "maple:effect-islands",
	hooks: {
		"astro:config:setup": ({ addRenderer }) => {
			addRenderer({
				name: "effect-island",
				serverEntrypoint: fileURLToPath(new URL("./server.ts", import.meta.url)),
				clientEntrypoint: fileURLToPath(new URL("./client.ts", import.meta.url)),
			})
		},
	},
})
