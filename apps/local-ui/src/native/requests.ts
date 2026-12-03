// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What a Local page asks of the root (navigation, the remembered range, Back, the shared signal
 * presence, a refresh in place) and what the root tells the open page (the stale-data notice's Try
 * again). Pages run the Commands below; the root (`root/LocalRoot.ts`) reads `RootRequests`.
 */
import { Command, Subscription } from "@effect/ui"
import { Context, Effect, Layer, PubSub, Queue, Schema, Stream } from "effect"

/** A page's request, as the root folds it. */
export const RootRequest = Schema.Union([
	/** Navigate to a hash, replacing the current history entry or pushing a new one. */
	Schema.TaggedStruct("RequestedNavigation", { hash: Schema.String, isReplace: Schema.Boolean }),
	/** History back when in-app history exists, else the list at `fallbackHash`. */
	Schema.TaggedStruct("RequestedBack", { fallbackHash: Schema.String }),
	/** A range pick: remembered for pages opened without one, then the hash replaces. */
	Schema.TaggedStruct("RememberedRange", { range: Schema.String, hash: Schema.String }),
	/** An empty state is on screen: the root reads (or reuses) the shared signal presence. */
	Schema.TaggedStruct("RequestedSignalPresence", {}),
	/** Refresh refetched the page in place: the root re-probes the server and marks presence stale. */
	Schema.TaggedStruct("RefetchedInPlace", {}),
])
export type RootRequest = typeof RootRequest.Type

export class RootRequests extends Context.Service<
	RootRequests,
	{
		readonly offer: (request: RootRequest) => Effect.Effect<void>
		/** The pages' requests in order; the root is their one reader. */
		readonly requests: Stream.Stream<RootRequest>
		/** The stale-data notice's Try again, to every mounted page. */
		readonly requestRefresh: Effect.Effect<void>
		readonly refreshes: Stream.Stream<void>
	}
>()("@maple/local-ui/native/RootRequests") {
	static readonly layer: Layer.Layer<RootRequests> = Layer.effect(
		RootRequests,
		Effect.gen(function* () {
			const queue = yield* Queue.unbounded<RootRequest>()
			const refreshes = yield* PubSub.unbounded<void>()
			return {
				offer: (request) => Effect.asVoid(Queue.offer(queue, request)),
				requests: Stream.fromQueue(queue),
				requestRefresh: Effect.asVoid(PubSub.publish(refreshes, undefined)),
				refreshes: Stream.fromPubSub(refreshes),
			}
		}),
	)

	/** Drops every request and never refreshes: tests and labs that do not look at them. */
	static readonly silent: Layer.Layer<RootRequests> = Layer.succeed(RootRequests, {
		offer: () => Effect.void,
		requests: Stream.never,
		requestRefresh: Effect.void,
		refreshes: Stream.never,
	})
}

/** The root's refresh requests as the page's `message`, for as long as the page is mounted. */
export const onRefreshRequested = <Msg>(message: Msg) =>
	Subscription.make(
		"root-refresh",
		Stream.unwrap(Effect.map(Effect.service(RootRequests), (root) => Stream.as(root.refreshes, message))),
	)

const root = Effect.service(RootRequests)

/** A navigation to a hash; the root owns the URL. */
export class Navigate extends Command.Service<Navigate>()("local/Navigate", {
	args: { hash: Schema.String, isReplace: Schema.Boolean },
}) {
	static readonly layer = this.toLayer(
		Effect.map(root, (r) => (args) => r.offer({ _tag: "RequestedNavigation", ...args })),
	)
}

/** A range pick: the root remembers it for pages opened without one, then navigates. */
export class RememberRange extends Command.Service<RememberRange>()("local/RememberRange", {
	args: { range: Schema.String, hash: Schema.String },
}) {
	static readonly layer = this.toLayer(
		Effect.map(root, (r) => (args) => r.offer({ _tag: "RememberedRange", ...args })),
	)
}

/** Back: history back when in-app history exists, else the list at `fallbackHash`. */
export class GoBack extends Command.Service<GoBack>()("local/GoBack", {
	args: { fallbackHash: Schema.String },
}) {
	static readonly layer = this.toLayer(
		Effect.map(root, (r) => (args) => r.offer({ _tag: "RequestedBack", ...args })),
	)
}

/** An empty state is on screen: the root reads (or reuses) the shared signal presence. */
export class RequestPresence extends Command.Service<RequestPresence>()("local/RequestPresence", {
	args: {},
}) {
	static readonly layer = this.toLayer(
		Effect.map(root, (r) => () => r.offer({ _tag: "RequestedSignalPresence" })),
	)
}

/** Refresh refetched the page in place: the root re-probes the server and marks presence stale. */
export class RefetchedInPlace extends Command.Service<RefetchedInPlace>()("local/RefetchedInPlace", {
	args: {},
}) {
	static readonly layer = this.toLayer(Effect.map(root, (r) => () => r.offer({ _tag: "RefetchedInPlace" })))
}

/** Every request above, over the root's `RootRequests`. */
export const localRequestsLayer = [
	Navigate.layer,
	RememberRange.layer,
	GoBack.layer,
	RequestPresence.layer,
	RefetchedInPlace.layer,
] as const
