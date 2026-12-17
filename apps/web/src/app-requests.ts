// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What a native page asks the app for, one silent Command per `PageRequest` case. In the
 * island phase they write to the page's `Outbox`; after the root swap the same Commands are
 * answered by the root's providers. A page provides them all with `appRequestsLayer`.
 */
import { Command } from "effect/ui"
import { Effect, Schema } from "effect"
import { NavigationToast, PageRequest } from "./page-context"
import { NativeToast, Outbox } from "./outbox"

/** The page's outbox, which every request below writes one report to. */
const outbox = Effect.service(Outbox)

/**
 * A toast the root shows. With an `action`, its button sends `ClickedToastAction` with the
 * `actionId` back to the page (`onIslandEvents`), if the page is still open; a `rootAction`
 * runs in the root instead, so it outlives the page.
 */
export class ShowToast extends Command.Service<ShowToast>()("app/ShowToast", {
	args: NativeToast.fields,
}) {
	static readonly layer = this.toLayer(
		Effect.map(outbox, (box) => (toast) => box.report({ _tag: "Toast", toast })),
	)
}

/** A plain success or error toast with an optional description. */
export const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

/** An in-app navigation; the root owns the URL. A toast or two may come with it. */
export class Navigate extends Command.Service<Navigate>()("app/Navigate", {
	args: {
		url: Schema.String,
		isReplace: Schema.Boolean,
		toast: Schema.optionalKey(NavigationToast),
		/** A second toast after the first (an import's "Imported with N warnings"). */
		followUpToast: Schema.optionalKey(NavigationToast),
		/** A confirmed checkout's URL cleanup: the root re-reads the app's customer too. */
		refreshesCustomer: Schema.optionalKey(Schema.Boolean),
	},
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) => (args) => box.report({ _tag: "Request", out: PageRequest.RequestedNavigation(args) }),
		),
	)
}

/**
 * Leaves a page that blocks navigation, after the user confirmed: answers `BlockedNavigation`.
 * The root drops the page's guard first, so this navigation is not held again.
 */
export class LeavePage extends Command.Service<LeavePage>()("app/LeavePage", {
	args: { url: Schema.String, isReplace: Schema.Boolean },
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) =>
				({ url, isReplace }) =>
					box.report({ _tag: "Leave", url, isReplace }),
		),
	)
}

/** Sets the org-global namespace pin (the shell's org menu owns it), or clears it with `None`. */
export class PinNamespace extends Command.Service<PinNamespace>()("app/PinNamespace", {
	args: { maybeNamespace: Schema.Option(Schema.String) },
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) => (args) => box.report({ _tag: "Request", out: PageRequest.RequestedNamespacePin(args) }),
		),
	)
}

/**
 * Reads the sidebar's presence probe and integration statuses. The shell owns those reads; below
 * `md` its sidebar is unmounted, so a page that needs them asks. They arrive in `context.infra`.
 */
export class ReadInfraSurfaces extends Command.Service<ReadInfraSurfaces>()("app/ReadInfraSurfaces", {}) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) => () =>
				box.report({
					_tag: "Request",
					out: PageRequest.RequestedInfraSurfaces({ isRefresh: false }),
				}),
		),
	)
}

/** A page's reload: the shell reads its presence probe and integration statuses again. */
export class RefreshInfraSurfaces extends Command.Service<RefreshInfraSurfaces>()(
	"app/RefreshInfraSurfaces",
	{},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) => () =>
				box.report({ _tag: "Request", out: PageRequest.RequestedInfraSurfaces({ isRefresh: true }) }),
		),
	)
}

/** Recreates the org's synced collections. */
export class ReconnectOrgCollections extends Command.Service<ReconnectOrgCollections>()(
	"app/ReconnectOrgCollections",
	{},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) => () =>
				box.report({ _tag: "Request", out: PageRequest.RequestedReconnectOrgCollections() }),
		),
	)
}

/** After a billing change: the root re-reads the app's customer (plan gate, quota banners). */
export class RefreshCustomer extends Command.Service<RefreshCustomer>()("app/RefreshCustomer", {
	args: { toast: Schema.optionalKey(NavigationToast) },
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) => (args) =>
				box.report({ _tag: "Request", out: PageRequest.RequestedCustomerRefresh(args) }),
		),
	)
}

/** Closes the page's rail sheet below `lg`: the shell holds which rail sheet is open (`openRail`). */
export class CloseRailSheet extends Command.Service<CloseRailSheet>()("app/CloseRailSheet", {}) {
	static readonly layer = this.toLayer(
		Effect.map(
			outbox,
			(box) => () => box.report({ _tag: "Request", out: PageRequest.RequestedRailSheetClose() }),
		),
	)
}

/** Every app request, for a page's `Component.provide`. */
export const appRequestsLayer = [
	ShowToast.layer,
	Navigate.layer,
	LeavePage.layer,
	PinNamespace.layer,
	ReadInfraSurfaces.layer,
	RefreshInfraSurfaces.layer,
	ReconnectOrgCollections.layer,
	RefreshCustomer.layer,
	CloseRailSheet.layer,
] as const
