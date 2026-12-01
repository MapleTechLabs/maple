// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What a native page asks the app for, one Command each, silent to the page. These replace the
 * `PageOutMessage`s a Foldkit page returns. In the island phase they go to the page's `Outbox`;
 * after the root swap the same Commands are answered by the root's providers.
 */
import { Command } from "@effect/ui"
import { Effect, Schema } from "effect"
import { ToastType } from "@maple/views/ui/toast"
import { PageOutMessage } from "../page/contract"
import { Outbox } from "./outbox"

/** A toast the root shows; no timeout means the toast's default. */
export class ShowToast extends Command.Service<ShowToast>()("app/ShowToast", {
	args: {
		type: ToastType,
		title: Schema.String,
		description: Schema.String,
		timeoutMs: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	},
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const outbox = yield* Outbox
			return (toast) => outbox.request(PageOutMessage.RequestedToast(toast))
		}),
	)
}

/** An in-app navigation; the root owns the URL. */
export class Navigate extends Command.Service<Navigate>()("app/Navigate", {
	args: { url: Schema.String, isReplace: Schema.Boolean },
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const outbox = yield* Outbox
			return ({ url, isReplace }) =>
				outbox.request(PageOutMessage.RequestedNavigation({ url, isReplace }))
		}),
	)
}

/** Every app request, for a page's `Component.provide`. */
export const appRequestsLayer = [ShowToast.layer, Navigate.layer] as const
