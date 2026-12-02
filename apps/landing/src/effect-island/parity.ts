// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An island's server markup, normalised as `@maple/views/parity/render` does, so a test holds it
 * to its `__parity__` baseline (the markup the Foldkit island rendered before the port). Test-only.
 */
import { componentHtml } from "@maple/views/parity/render"
import { Effect, Layer, Schema } from "effect"
import type { Island } from "./island"

/** The Effect UI island's server markup for `props`. */
export const islandHtml = (island: Island, props: unknown): Promise<string> =>
	island.use((config) =>
		Effect.runPromise(Schema.decodeUnknownEffect(config.Props)(props)).then((decoded) =>
			componentHtml(config.component, decoded, Layer.empty),
		),
	)
