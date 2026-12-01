// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What a native page reports to the Foldkit root it is mounted in: its requests (the
 * `PageOutMessage`s a Foldkit page returns) and its chrome (breadcrumbs). Each island provides one
 * `Outbox`; the app request Commands and the chrome Subscription write to it. Island phase only:
 * after the root swap the root's providers receive these directly.
 */
import { Context, Effect, Layer } from "effect"
import type { BreadcrumbEntry } from "../shell"
import type { PageOutMessage } from "../page/contract"

export interface OutboxWrites {
	readonly request: (out: PageOutMessage) => Effect.Effect<void>
	readonly breadcrumbs: (entries: ReadonlyArray<BreadcrumbEntry>) => Effect.Effect<void>
}

export class Outbox extends Context.Service<Outbox, OutboxWrites>()("@maple/web/native/Outbox") {
	/** An outbox over two plain callbacks, as the island mount hands them over. */
	static readonly make = (callbacks: {
		readonly request: (out: PageOutMessage) => void
		readonly breadcrumbs: (entries: ReadonlyArray<BreadcrumbEntry>) => void
	}): Layer.Layer<Outbox> =>
		Layer.succeed(Outbox, {
			request: (out) => Effect.sync(() => callbacks.request(out)),
			breadcrumbs: (entries) => Effect.sync(() => callbacks.breadcrumbs(entries)),
		})
}
