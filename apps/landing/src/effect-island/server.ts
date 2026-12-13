// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlServer } from "effect/ui/html"
import { Number as Num, Array as Arr, Effect, Option, Predicate, Schema, String as Str } from "effect"
import { isIsland, STATE_ATTRIBUTE } from "./island"

/**
 * Effect UI's render bookkeeping is HTML comments. A static island never hydrates, so it ships
 * without them: each `<!--` drops what follows up to its `-->` (all of it when unclosed).
 */
const withoutMarkers = (html: string): string => {
	const [head, ...rest] = Str.split("<!--")(html)
	return Arr.join(
		[
			head,
			...Arr.map(rest, (part) => {
				const end = Str.indexOf("-->")(part)
				return Option.isSome(end) ? Str.slice(Num.sum(end.value, 3))(part) : ""
			}),
		],
		"",
	)
}

let renders = 0

const hydrates = (metadata: unknown): boolean =>
	Predicate.hasProperty(metadata, "hydrate") && metadata.hydrate !== undefined

/**
 * Astro's server half. A hydrated island ships its markup with the state the client adopts, in a
 * JSON script the client reads and removes before hydrating; each render gets its own key so two
 * islands of one component on a page are two roots. A static island is its markup only.
 */
const check = (component: unknown): Promise<boolean> => Promise.resolve(isIsland(component))

const renderToStaticMarkup = (
	component: unknown,
	props: unknown,
	_children?: unknown,
	metadata?: unknown,
): Promise<{ html: string }> => {
	if (!isIsland(component)) return Promise.resolve({ html: "" })
	const live = hydrates(metadata)
	renders = Num.increment(renders)
	const key = String(renders)
	return Effect.runPromise(
		component.use((config) =>
			Schema.decodeUnknownEffect(config.Props)(props).pipe(
				Effect.flatMap((decoded) =>
					HtmlServer.renderToHtml(config.component, Effect.succeed(decoded), { static: true, key }),
				),
				Effect.map(({ html, state }) => ({
					html: live
						? `${html}<script type="application/json" ${STATE_ATTRIBUTE}>${HtmlServer.serializeState(state)}</script>`
						: withoutMarkers(html),
				})),
			),
		),
	)
}

export default { name: "effect-island", check, renderToStaticMarkup }
