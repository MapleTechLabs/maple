import { OrgId } from "@maple/domain"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { Command, type Submodel, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as Toast from "@maple/views/ui/toast"
import * as ToastView from "@maple/views/ui/toast-view"
import type {
	PageContext,
	PageMessageBase,
	PageOutMessage,
	PageSlotBase,
	PageStep,
	PageViewInputs,
} from "../page/contract"
import type { Resources } from "../platform/resources"
import { type AppRoute, hrefOf } from "../route"
import { Message as ShellMessage } from "../shell/message"
import {
	closeRailSheets,
	Model as ShellModel,
	openRailOf,
	type ShellClerk,
	type ShellFlags,
	shellAudience,
} from "../shell/model"
import type { PageSourceRef } from "../shell/source-link"
import { resolveSourceLink } from "../shell/source-link"
import type { BreadcrumbEntry } from "../shell/view-topbar"
import { foldLabShell, initLabShell, labShellView } from "./shell-frame"
import { foldLabToasts, initLabToasts } from "./toasts"

// A routed page hosted in a lab the way the root hosts it: its slot inside the real shell, its
// breadcrumbs, source and top bar controls in the shell's top bar, its toast requests as toasts.
// Kept off the shell barrel (its streams read `window` on import) so a scene test can run it.

/** Which fixture a shell lab draws: the demo data or the worst case it can meet. */
export const LabData = Schema.Literals(["demo", "worst"])
export type LabData = typeof LabData.Type

/** What the lab needs of a page definition (`definePage`, so `defineNativePage` too). */
export interface ShellLabPage<Slot extends PageSlotBase, Wrapped extends PageMessageBase> {
	readonly Slot: Schema.Codec<Slot, unknown>
	readonly Wrapped: Schema.Codec<Wrapped, unknown>
	readonly init: (
		route: AppRoute,
		context: PageContext,
		instance: number,
	) => Option.Option<PageStep<Slot, Wrapped>>
	readonly update: (
		slot: PageSlotBase,
		message: PageMessageBase,
		context: PageContext,
	) => Option.Option<PageStep<Slot, Wrapped>>
	readonly breadcrumbs: (slot: PageSlotBase) => ReadonlyArray<BreadcrumbEntry>
	readonly source: (slot: PageSlotBase) => PageSourceRef | null
	readonly hostView: Submodel.View<PageSlotBase, Wrapped, PageViewInputs>
	readonly hostTopbarActions: Submodel.View<PageSlotBase, Wrapped, PageViewInputs>
}

/** What the lab boots from: the shell's own flags and the org of the stored token, if any. */
export interface ShellLabFlags {
	readonly shell: ShellFlags
	readonly maybeOrgId: Option.Option<string>
}

export interface ShellLabState<Item extends string> {
	/** The lab's path, for the state bar's links. */
	readonly path: string
	readonly items: ReadonlyArray<Item>
	readonly item: Item
	readonly data: LabData
}

/** The state bar's link to another item or data mode; a full load, so each state boots fresh. */
export const shellLabHref = <Item extends string>(
	state: ShellLabState<Item>,
	change: Partial<{ item: Item; data: LabData }>,
): string => {
	const item = change.item ?? state.item
	const data = change.data ?? state.data
	return `${state.path}?item=${item}${data === "worst" ? "&data=worst" : ""}`
}

/** The page's request as toasts the lab shows; it has no URL to move, so a navigation shows only its toasts. */
const toastsOf = (out: PageOutMessage): ReadonlyArray<Toast.AddOptions> => {
	const asToast = (toast: {
		readonly type: Toast.AddOptions["type"]
		readonly title: string
		readonly description: string
		readonly timeoutMs?: number | null | undefined
	}): Toast.AddOptions => ({
		...(toast.type === undefined ? undefined : { type: toast.type }),
		title: toast.title,
		description: toast.description,
		...(toast.timeoutMs === null || toast.timeoutMs === undefined
			? undefined
			: { timeoutMs: toast.timeoutMs }),
	})
	switch (out._tag) {
		case "RequestedToast":
			return [asToast(out)]
		case "RequestedNavigation":
			return Arr.map(
				Arr.filter([out.toast, out.followUpToast], (toast) => toast !== undefined),
				asToast,
			)
		default:
			return []
	}
}

/**
 * The Foldkit program of a shell lab: the shell around `page`, entered at `route` for `orgId`,
 * with a bar that switches the lab's `?item=` and `?data=`.
 */
export const shellLabProgram = <
	Slot extends PageSlotBase,
	Wrapped extends PageMessageBase,
	Item extends string,
>(
	page: ShellLabPage<Slot, Wrapped>,
	options: Readonly<{
		route: AppRoute
		orgId: string
		state: ShellLabState<Item>
		/** The signed-in viewer the shell draws for (an analyst's sidebar); the lab's default without. */
		clerk?: ShellClerk | undefined
	}>,
) => {
	const Model = Schema.Struct({
		shell: ShellModel,
		page: Schema.NullOr(page.Slot),
		toasts: Toast.Model,
	})
	type Model = typeof Model.Type

	const Message = defineMessageUnion({
		GotShellMessage: { message: ShellMessage },
		GotPageMessage: { message: page.Wrapped },
		GotToastMessage: { message: Toast.Message },
	})
	type Message = typeof Message.Type

	type Return = Update.Return<Model, Message, Resources>
	const toShell = (message: ShellMessage) => Message.GotShellMessage({ message })
	const toPage = (message: Wrapped) => Message.GotPageMessage({ message })
	const toToast = (message: Toast.Message) => Message.GotToastMessage({ message })

	const context: PageContext = {
		orgId: OrgId.make(options.orgId),
		pinnedNamespace: null,
		timeZone: "UTC",
		audience: options.clerk === undefined ? "operator" : shellAudience(options.clerk),
	}
	const currentPath = Str.split("?")(hrefOf(options.route))[0] ?? "/"

	/** The page's step written into the lab: its slot, its Commands, its requests as toasts. */
	const applyStep = (model: Model, step: PageStep<Slot, Wrapped>): Return => {
		const shown = Arr.reduce(
			Option.match(step.outMessage, { onNone: () => [], onSome: toastsOf }),
			{ toasts: model.toasts, commands: Arr.empty<Command.Command<Message, never, Resources>>() },
			(acc, options) => {
				const added = Toast.add(acc.toasts, options)
				return {
					toasts: added.model,
					commands: [
						...acc.commands,
						...Arr.map(added.commands ?? [], Command.mapMessage(toToast)),
					],
				}
			},
		)
		// The shell answers a rail sheet's close, as the root does.
		const closesRail = Option.exists(step.outMessage, (out) => out._tag === "RequestedRailSheetClose")
		return {
			model: {
				...model,
				shell: closesRail ? closeRailSheets(model.shell) : model.shell,
				page: step.slot,
				toasts: shown.toasts,
			},
			commands: [...Arr.map(step.commands, Command.mapMessage(toPage)), ...shown.commands],
		}
	}

	const init = (flags: ShellLabFlags): Return => {
		const shell = initLabShell(flags)
		const base: Model = { shell: shell.model, page: null, toasts: initLabToasts() }
		const shellCommands = Arr.map(shell.commands ?? [], Command.mapMessage(toShell))
		return Option.match(page.init(options.route, context, 0), {
			onNone: () => ({ model: base, commands: shellCommands }),
			onSome: (step) => {
				const entered = applyStep(base, step)
				return { model: entered.model, commands: [...shellCommands, ...(entered.commands ?? [])] }
			},
		})
	}

	const foldShell = foldLabShell<Model, Message>(toShell)
	const foldToasts = foldLabToasts<Model, Message>(toToast)

	const update = (model: Model, message: Message): Return =>
		Message.match(message, {
			GotShellMessage: ({ message: shellMessage }) => foldShell(model, shellMessage),
			GotToastMessage: ({ message: toastMessage }) => foldToasts(model, toastMessage),
			GotPageMessage: ({ message: pageMessage }) =>
				model.page === null
					? { model }
					: Option.match(page.update(model.page, pageMessage, context), {
							onNone: () => ({ model }),
							onSome: (step) => applyStep(model, step),
						}),
		})

	const inputsOf = (model: Model): PageViewInputs => ({
		context,
		isMobile: model.shell.isMobile,
		isBelowSm: model.shell.isBelowSm,
		isBelowLg: model.shell.isFilterCollapsed,
		openRail: openRailOf(model.shell),
	})

	const view = (model: Model, h: HtmlBuilder<Message>): Html => {
		const slot = model.page
		const hosted = (slotId: string, hostView: ShellLabPage<Slot, Wrapped>["hostView"]) => () =>
			slot === null
				? h.empty
				: h.submodel({
						slotId,
						model: slot,
						view: hostView,
						viewInputs: inputsOf(model),
						toParentMessage: toPage,
					})
		const source = slot === null ? null : page.source(slot)
		const frameOf = (current: typeof slot) => {
			const frame = {
				currentPath,
				breadcrumbs: current === null ? [] : page.breadcrumbs(current),
				page: hosted("lab-page", page.hostView),
				topbarActions: hosted("lab-page-topbar", page.hostTopbarActions),
				sourceLink: source === null ? null : resolveSourceLink(source, null),
			}
			return options.clerk === undefined ? frame : { ...frame, clerk: options.clerk }
		}
		return h.div(
			[h.Id("app")],
			[
				...labShellView(h, model.shell, toShell, frameOf(slot)),
				stateBar(h, options.state),
				...ToastView.regions(h, model.toasts, toToast),
			],
		)
	}

	return { Model, Message, init, update, view, toShell }
}

const pill = <M>(h: HtmlBuilder<M>, href: string, label: string, isCurrent: boolean): Html =>
	h.a(
		[
			h.Key(href),
			h.Href(href),
			...(isCurrent ? [h.AriaCurrent("page")] : []),
			h.Class(
				isCurrent
					? "shrink-0 rounded-full bg-background px-3 py-1 text-xs text-foreground"
					: "shrink-0 rounded-full px-3 py-1 text-xs text-muted-foreground",
			),
		],
		[label],
	)

/** The lab's own controls, floating over the page: Demo data / Worst case first (it stays in view on a phone), then the item. */
const stateBar = <M, Item extends string>(h: HtmlBuilder<M>, state: ShellLabState<Item>): Html =>
	h.div(
		[h.Class("pointer-events-none fixed inset-x-4 bottom-3 z-50 flex justify-center")],
		[
			h.nav(
				[
					h.AriaLabel("Lab state"),
					h.Class(
						"pointer-events-auto flex max-w-full gap-2 overflow-x-auto rounded-full border bg-muted p-1 shadow-float",
					),
				],
				[
					h.div(
						[h.Class("flex shrink-0 gap-0.5 border-r pr-2")],
						[
							pill(
								h,
								shellLabHref(state, { data: "demo" }),
								"Demo data",
								state.data === "demo",
							),
							pill(
								h,
								shellLabHref(state, { data: "worst" }),
								"Worst case",
								state.data === "worst",
							),
						],
					),
					h.div(
						[h.Class("flex gap-0.5")],
						Arr.map(state.items, (item) =>
							pill(h, shellLabHref(state, { item }), item, item === state.item),
						),
					),
				],
			),
		],
	)
