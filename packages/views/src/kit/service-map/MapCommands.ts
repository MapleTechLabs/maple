// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command } from "@effect/ui"
import { Array as Arr, Duration, Effect, Option, Record as Rec, Schema } from "effect"
import { DEFAULT_LAYOUT_CONFIG } from "../../service-map/graph/service-map-utils"
import { EffectiveGraphSchema } from "../../service-map/map/graph"
import { ElkLayoutError, Message } from "../../service-map/map/service-map"
import { Positions } from "../../service-map/map/state"

// The service map's Commands (Effect UI), as `service-map/map/service-map` defines them for Foldkit:
// ELK in its worker, the layout grace, the bridge's paint and the camera write. `mapCommands`
// turns what the map's `update` asked for into these, so the owner runs them with `$.run`.

/** ELK in its worker (`layoutServiceMapWithElk`); the module and elkjs load on first use. */
export const RunElkLayout = Command.make(
	"RunElkLayout",
	{ args: { signature: Schema.String, graph: EffectiveGraphSchema, previous: Schema.Option(Positions) } },
	({ signature, graph, previous }) =>
		Effect.tryPromise({
			try: () =>
				import("../../service-map/graph/service-map-elk").then((elk) =>
					elk.layoutServiceMapWithElk(
						[...graph.nodes],
						[...graph.edges],
						{ ...DEFAULT_LAYOUT_CONFIG },
						Option.getOrUndefined(
							Option.map(previous, (positions) => new Map(Rec.toEntries(positions))),
						),
					),
				),
			catch: (cause) => new ElkLayoutError({ message: "The ELK layout failed", cause }),
		}).pipe(
			Effect.map((result) =>
				Message.SucceededElkLayout({ signature, positions: Rec.fromEntries(result.positions) }),
			),
			Effect.orElseSucceed(() => Message.FailedElkLayout({ signature })),
		),
)

/** The 2 s after which the synchronous layout is revealed if ELK has not answered. */
export const WaitLayoutGrace = Command.make(
	"WaitLayoutGrace",
	{ args: { signature: Schema.String } },
	({ signature }) =>
		Effect.sleep(Duration.seconds(2)).pipe(Effect.as(Message.ElapsedLayoutGrace({ signature }))),
)

/** Two frames: the bridge's patch, then the paint that shows it. */
export const WaitBridgePaint = Command.make(
	"WaitServiceMapBridgePaint",
	{ args: { signature: Schema.String } },
	({ signature }) =>
		Effect.callback<ReturnType<typeof Message.PaintedBridge>>((resume) => {
			const handle = { id: 0 }
			handle.id = requestAnimationFrame(() => {
				handle.id = requestAnimationFrame(() =>
					resume(Effect.succeed(Message.PaintedBridge({ signature }))),
				)
			})
			return Effect.sync(() => cancelAnimationFrame(handle.id))
		}),
)

/** Coalesces a burst of camera changes into one write (`VIEWPORT_PERSIST_DEBOUNCE_MS`). */
export const WaitCameraWrite = Command.make(
	"WaitServiceMapCameraWrite",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.sleep(Duration.millis(400)).pipe(Effect.as(Message.ElapsedCameraWrite({ version }))),
)

export type MapCommand =
	| ReturnType<typeof RunElkLayout.make>
	| ReturnType<typeof WaitLayoutGrace.make>
	| ReturnType<typeof WaitBridgePaint.make>
	| ReturnType<typeof WaitCameraWrite.make>

/** What the map's `update` returns: Foldkit Command values, read by name and args. */
type FoldkitCommand = Readonly<{ name: string; args?: Readonly<Record<string, unknown>> }>

const isLayout = Schema.is(
	Schema.Struct({
		signature: Schema.String,
		graph: EffectiveGraphSchema,
		previous: Schema.Option(Positions),
	}),
)
const isSignature = Schema.is(Schema.Struct({ signature: Schema.String }))
const isVersion = Schema.is(Schema.Struct({ version: Schema.Number }))

const commandOf = (command: FoldkitCommand): ReadonlyArray<MapCommand> => {
	const args = command.args ?? {}
	switch (command.name) {
		case "RunElkLayout":
			return isLayout(args) ? [RunElkLayout.make(args)] : []
		case "WaitLayoutGrace":
			return isSignature(args) ? [WaitLayoutGrace.make({ signature: args.signature })] : []
		case "WaitServiceMapBridgePaint":
			return isSignature(args) ? [WaitBridgePaint.make({ signature: args.signature })] : []
		case "WaitServiceMapCameraWrite":
			return isVersion(args) ? [WaitCameraWrite.make({ version: args.version })] : []
		default:
			return []
	}
}

/**
 * The map's Commands as Effect UI Commands. The toolbar, legend and split no longer run Foldkit
 * submodels, so the map's own four are all it asks for here; anything else is dropped.
 */
export const mapCommands = (commands: ReadonlyArray<FoldkitCommand> | undefined): ReadonlyArray<MapCommand> =>
	Arr.flatMap(commands ?? [], commandOf)
