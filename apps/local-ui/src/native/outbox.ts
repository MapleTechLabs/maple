// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What a native Local page tells the Foldkit root: the `PageOutMessage`s a Foldkit page returns.
 * Island phase only: after the root swap the root's providers answer the same Commands.
 */
import { Command } from "@effect/ui"
import { Context, Effect, Layer, Schema } from "effect"
import { PageOutMessage } from "../page/contract"

export class Outbox extends Context.Service<
	Outbox,
	{ readonly report: (out: PageOutMessage) => Effect.Effect<void> }
>()("@maple/local-ui/native/Outbox") {
	/** An outbox over a plain callback, as the island mount hands it over. */
	static readonly make = (report: (out: PageOutMessage) => void): Layer.Layer<Outbox> =>
		Layer.succeed(Outbox, { report: (out) => Effect.sync(() => report(out)) })

	/** An outbox that drops every report: tests and labs that do not look at it. */
	static readonly silent: Layer.Layer<Outbox> = Outbox.make(() => undefined)
}

const outbox = Effect.service(Outbox)

/** A navigation to a hash; the root owns the URL. */
export class Navigate extends Command.Service<Navigate>()("local/Navigate", {
	args: { hash: Schema.String, isReplace: Schema.Boolean },
}) {
	static readonly layer = this.toLayer(
		Effect.map(outbox, (box) => (args) => box.report(PageOutMessage.RequestedNavigation(args))),
	)
}

/** A range pick: the root remembers it for pages opened without one, then navigates. */
export class RememberRange extends Command.Service<RememberRange>()("local/RememberRange", {
	args: { range: Schema.String, hash: Schema.String },
}) {
	static readonly layer = this.toLayer(
		Effect.map(outbox, (box) => (args) => box.report(PageOutMessage.RememberedRange(args))),
	)
}

/** Back: history back when in-app history exists, else the list at `fallbackHash`. */
export class GoBack extends Command.Service<GoBack>()("local/GoBack", {
	args: { fallbackHash: Schema.String },
}) {
	static readonly layer = this.toLayer(
		Effect.map(outbox, (box) => (args) => box.report(PageOutMessage.RequestedBack(args))),
	)
}

/** An empty state is on screen: the root reads (or reuses) the shared signal presence. */
export class RequestPresence extends Command.Service<RequestPresence>()("local/RequestPresence", {
	args: {},
}) {
	static readonly layer = this.toLayer(
		Effect.map(outbox, (box) => () => box.report(PageOutMessage.RequestedSignalPresence())),
	)
}

/** Refresh refetched the page in place: the root re-probes the server and marks presence stale. */
export class RefetchedInPlace extends Command.Service<RefetchedInPlace>()("local/RefetchedInPlace", {
	args: {},
}) {
	static readonly layer = this.toLayer(
		Effect.map(outbox, (box) => () => box.report(PageOutMessage.RefetchedInPlace())),
	)
}

/** Every request above, over the island's `Outbox`. */
export const localRequestsLayer = [
	Navigate.layer,
	RememberRange.layer,
	GoBack.layer,
	RequestPresence.layer,
	RefetchedInPlace.layer,
] as const
