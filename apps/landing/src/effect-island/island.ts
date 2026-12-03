// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { Html, type HtmlHydrate } from "@effect/ui/html"
import { Predicate, Schema } from "effect"

/** A root component as `HtmlHydrate.hydrateEffect` takes it: HTML, needing no service. */
export type IslandComponent<Name extends string, Props, Model, Msg, Events> = Parameters<
	typeof HtmlHydrate.hydrateEffect<Name, Props, Model, Msg, Events, never, Html.Elements>
>[0]

/**
 * An Effect UI component an `.astro` file uses like a component: `<Island prop={..} client:visible />`.
 * The server renders it to markup and, under a `client:*` directive, the state the browser adopts;
 * the browser then hydrates that markup in place. Without a directive it stays static markup.
 */
export type IslandConfig<Name extends string, Props, Model, Msg, Events> = Readonly<{
	component: IslandComponent<Name, Props, Model, Msg, Events>
	/** How Astro's props (plain JSON) decode to the component's props. */
	Props: Schema.Codec<Props, unknown>
}>

/** What the renderer holds: a component whose types it only needs to keep consistent. */
export type Island = Readonly<{
	kind: typeof ISLAND_KIND
	use: <R>(
		f: <Name extends string, Props, Model, Msg, Events>(
			config: IslandConfig<Name, Props, Model, Msg, Events>,
		) => R,
	) => R
}>

const ISLAND_KIND = "maple.effect-island"

export const makeIsland = <Name extends string, Props, Model, Msg, Events>(
	config: IslandConfig<Name, Props, Model, Msg, Events>,
): Island => ({ kind: ISLAND_KIND, use: (f) => f(config) })

/**
 * An island with nothing to click: its props are all it draws. Use it without a `client:*` directive,
 * and it ships as markup only.
 */
export const makeStaticIsland = <Name extends string, Props>(
	config: Readonly<{
		name: Name
		Props: Schema.Codec<Props, unknown>
		view: (props: Props, h: Html.H<never>) => View.Content<never>
	}>,
): Island =>
	makeIsland({
		Props: config.Props,
		component: Html.component({
			name: config.name,
			props: config.Props,
			model: Schema.Struct({}),
			message: Schema.Never,
		}).make({ init: () => ({}), update: ($) => $.model, view: (h) => config.view(h.props, h) }),
	})

export const isIsland = (value: unknown): value is Island =>
	Predicate.hasProperty(value, "kind") && value.kind === ISLAND_KIND && Predicate.hasProperty(value, "use")

/** The element that carries a hydrated island's server state, inside its `<astro-island>`. */
export const STATE_ATTRIBUTE = "data-effect-island-state"
