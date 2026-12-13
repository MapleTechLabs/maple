// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The player's Mounts: the engine per seed, the trailing-range feeds and the page's keys. */
import { Mount } from "effect/ui"
import { watchPlayerInput } from "./player-input"
import { Effect, Queue, Schedule, Schema, Stream } from "effect"
import { REPLAY_EVENTS, runReplayEngine } from "../recording/replay-engine-mount"
import { ReplayDetailMessage as Msg } from "./messages"

/** The engine for one seed; the element is keyed by `seedVersion`, so a new seed is a new engine. */
export const MountReplayEngine = Mount.makeStream(
	"MountReplayEngine",
	{
		args: {
			seedVersion: Schema.Number,
			events: Schema.Array(Schema.Unknown),
			format: Schema.Literals(["rrweb", "video"]),
			startAtMs: Schema.NullOr(Schema.Number),
			shiftMs: Schema.Number,
		},
	},
	(element: Element, { seedVersion, events, format, startAtMs, shiftMs }) =>
		runReplayEngine<Msg>(
			element,
			{ events, format, startAtMs, shiftMs },
			{
				ready: (totalMs) => Msg.ReadiedEngine({ seedVersion, totalMs }),
				ticked: (currentMs) => Msg.TickedEngine({ seedVersion, currentMs }),
				finished: () => Msg.FinishedEngine({ seedVersion }),
				starved: (currentMs) => Msg.StarvedEngine({ seedVersion, currentMs }),
			},
		),
)

/** Hands one range to the engine; false while no engine has taken it yet (it is still starting). */
const offerEvents = (element: Element, events: ReadonlyArray<unknown>): boolean =>
	!element.isConnected ||
	!element.dispatchEvent(
		new CustomEvent(REPLAY_EVENTS, { detail: events, bubbles: true, cancelable: true }),
	)

/**
 * A range loaded after the seed: handed to the live engine beside it, then done. The engine listens
 * only once rrweb has loaded, so the offer repeats until the engine takes it or the span goes away.
 */
export const FeedReplayEvents = Mount.makeStream(
	"FeedReplayEvents",
	{ args: { events: Schema.Array(Schema.Unknown) } },
	(element: Element, { events }) =>
		Stream.fromEffect(
			Effect.sync(() => offerEvents(element, events)).pipe(
				Effect.repeat({ until: (taken) => taken, schedule: Schedule.spaced("50 millis") }),
				Effect.as(Msg.FedTrailingEvents()),
			),
		),
)

/** Both scrubbers and the shortcuts share the studio's lifetime, including fullscreen. */
export const WatchReplayPlayer = Mount.makeStream("WatchReplayPlayer", {}, (element: HTMLElement) =>
	Stream.callback<Msg>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => watchPlayerInput(element, (message) => Queue.offerUnsafe(queue, message))),
			(stop) => Effect.sync(stop),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)
