// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An island's server markup through each framework, normalised as `@maple/views/parity/render` does,
 * so a port's test holds it to the Foldkit island's `__parity__` baseline. Test-only.
 */
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Effect, Layer, Schema } from "effect"
import type { Island as FoldkitIsland, IslandConfig as FoldkitIslandConfig } from "../foldkit-island/island"
import type { Island } from "./island"

/** The Foldkit island's first view for `props`, as its server render wrote it. */
export const foldkitIslandHtml = (island: FoldkitIsland, props: unknown): Promise<string> =>
	island.use(
		<Model, Message extends { readonly _tag: string }, Props>(
			config: FoldkitIslandConfig<Model, Message, Props>,
		) =>
			Effect.runPromise(Schema.decodeUnknownEffect(config.Props)(props)).then((decoded) =>
				foldkitHtml<Message>((h) => config.view(config.init(decoded).model, h)),
			),
	)

/** The Effect UI island's server markup for `props`. */
export const islandHtml = (island: Island, props: unknown): Promise<string> =>
	island.use((config) =>
		Effect.runPromise(Schema.decodeUnknownEffect(config.Props)(props)).then((decoded) =>
			componentHtml(config.component, decoded, Layer.empty),
		),
	)
