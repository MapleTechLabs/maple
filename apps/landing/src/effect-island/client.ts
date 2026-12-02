// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { BrowserHost, HtmlHydrate } from "@effect/ui/html"
import { Effect, Exit, Option, Result, Schema, Scope } from "effect"
import { isIsland, STATE_ATTRIBUTE } from "./island"

/** The server state as `HtmlServer.serializeState` wrote it (`Renderer.State`). */
const State = Schema.fromJsonString(
	Schema.StructWithRest(
		Schema.Struct({
			"~deferred": Schema.optionalKey(Schema.Array(Schema.String)),
			"~query": Schema.optionalKey(Schema.Unknown),
			"~props": Schema.optionalKey(Schema.Unknown),
			"~reported": Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
			"~static": Schema.optionalKey(Schema.Boolean),
			"~key": Schema.optionalKey(Schema.String),
		}),
		[Schema.Record(Schema.String, Schema.Unknown)],
	),
)

/** Reads and removes the state script, so the island's element holds exactly the server's markup. */
const takeState = (element: HTMLElement) => {
	const script = element.querySelector(`:scope > script[${STATE_ATTRIBUTE}]`)
	if (script === null) return Option.none()
	script.remove()
	return Result.getSuccess(Schema.decodeResult(State)(script.textContent ?? ""))
}

/**
 * Astro's client half, called once the island's `client:*` directive fires. With the server's state
 * it hydrates: the server's nodes are adopted, not rebuilt. Without it (`client:only`, or state that
 * no longer decodes) it mounts fresh. The island lives until Astro unmounts it.
 */
export default (element: HTMLElement) =>
	(component: unknown, props: unknown): Promise<void> => {
		if (!isIsland(component)) return Promise.resolve()
		const state = takeState(element)
		return Effect.runPromise(
			component.use((config) =>
				Effect.gen(function* () {
					const decoded = yield* Schema.decodeUnknownEffect(config.Props)(props)
					const scope = yield* Scope.make()
					yield* Option.match(state, {
						onNone: () =>
							Effect.sync(() => element.replaceChildren()).pipe(
								Effect.andThen(
									BrowserHost.mountEffect(
										config.component,
										Effect.succeed(decoded),
										element,
										{
											head: false,
										},
									),
								),
							),
						onSome: (serverState) =>
							HtmlHydrate.hydrateEffect(
								config.component,
								Effect.succeed(decoded),
								element,
								serverState,
								{
									head: false,
								},
							),
					}).pipe(Scope.provide(scope))
					return scope
				}),
			),
		).then((scope) => {
			element.addEventListener("astro:unmount", () => Effect.runFork(Scope.close(scope, Exit.void)), {
				once: true,
			})
		})
	}
