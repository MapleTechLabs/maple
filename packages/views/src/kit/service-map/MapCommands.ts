import { Command } from "effect/ui"
import { Array as Arr, Duration, Effect, Option, Record as Rec, Schema } from "effect"
import { DEFAULT_LAYOUT_CONFIG } from "../../service-map/graph/service-map-utils"
import { EffectiveGraphSchema } from "../../service-map/map/graph"
import { ElkLayoutError, MapEffect, Message } from "../../service-map/map/service-map"
import { Positions } from "../../service-map/map/state"

// The service map's Commands (Effect UI): ELK in its worker, the layout grace, the bridge's paint
// and the camera write. `mapCommands` turns the `MapEffect`s a map step asked for into these, so
// the owner runs them with `$.run`.

/** ELK in its worker (`layoutServiceMapWithElk`); the module and elkjs load on first use. */
export const RunElkLayout = Command.make(
	"RunElkLayout",
	{ args: { signature: Schema.String, graph: EffectiveGraphSchema, previous: Schema.Option(Positions) } },
	({ signature, graph, previous }) =>
		Effect.tryPromise({
			try: () => import("../../service-map/graph/service-map-elk"),
			catch: (cause) => new ElkLayoutError({ message: "The ELK layout failed", cause }),
		}).pipe(
			Effect.flatMap((elk) =>
				elk
					.layoutServiceMapWithElk(
						[...graph.nodes],
						[...graph.edges],
						{ ...DEFAULT_LAYOUT_CONFIG },
						Option.getOrUndefined(
							Option.map(previous, (positions) => new Map(Rec.toEntries(positions))),
						),
					)
					.pipe(
						Effect.mapError(
							(cause) => new ElkLayoutError({ message: "The ELK layout failed", cause }),
						),
					),
			),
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

const commandOf = (effect: MapEffect): MapCommand =>
	MapEffect.match(effect, {
		RunElkLayout: ({ signature, graph, previous }) => RunElkLayout.make({ signature, graph, previous }),
		WaitLayoutGrace: ({ signature }) => WaitLayoutGrace.make({ signature }),
		WaitBridgePaint: ({ signature }) => WaitBridgePaint.make({ signature }),
		WaitCameraWrite: ({ version }) => WaitCameraWrite.make({ version }),
	})

/** The work a map step asked for (`MapStep.effects`), as Effect UI Commands for the owner to run. */
export const mapCommands = (effects: ReadonlyArray<MapEffect> | undefined): ReadonlyArray<MapCommand> =>
	Arr.map(effects ?? [], commandOf)
