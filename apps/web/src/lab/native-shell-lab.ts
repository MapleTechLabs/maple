import { Array as Arr, Option } from "effect"
import type { PageMessageBase, PageSlotBase } from "../page/contract"
import type { AppRoute } from "../route"
import type { ShellClerk } from "../shell"
import { LabShellFlags, labShellFlags, labShellSubscriptions } from "./app-shell"
import { defineLabWithFlags, type LabEntry } from "./define"
import { type LabData, type ShellLabPage, shellLabProgram } from "./native-shell-program"

/**
 * A lab entry for a routed page inside the real app shell. `/lab/<path>?item=<state>&data=worst`
 * picks the state and the fixture; each load defines the page for that state (`page(item, data)`,
 * a `defineNativePage` over fixture Layers) and hosts it as the root does.
 */
export const nativeShellLab = <
	const Item extends string,
	Slot extends PageSlotBase,
	Wrapped extends PageMessageBase,
>(
	title: string,
	options: Readonly<{
		path: string
		/** The states `?item=` picks from; the first is the default. */
		items: readonly [Item, ...ReadonlyArray<Item>]
		/** The route the page is entered on; per item for a state the URL carries (an open dialog). */
		route: AppRoute | ((item: Item) => AppRoute)
		orgId: string
		page: (item: Item, data: LabData) => ShellLabPage<Slot, Wrapped>
		/** The signed-in viewer the shell and page draw for (an analyst); the lab's default without. */
		clerk?: ShellClerk | undefined
	}>,
): LabEntry => ({
	title,
	start: (container) => {
		const search = new URLSearchParams(window.location.search)
		const requested = search.get("item")
		const item = Option.getOrElse(
			Arr.findFirst(options.items, (candidate) => candidate === requested),
			() => options.items[0],
		)
		const data: LabData = search.get("data") === "worst" ? "worst" : "demo"
		const program = shellLabProgram(options.page(item, data), {
			route: typeof options.route === "function" ? options.route(item) : options.route,
			orgId: options.orgId,
			state: { path: options.path, items: options.items, item, data },
			clerk: options.clerk,
		})
		type Model = typeof program.Model.Type
		type Message = typeof program.Message.Type
		defineLabWithFlags(title, {
			Model: program.Model,
			Flags: LabShellFlags,
			flags: labShellFlags,
			init: program.init,
			update: program.update,
			view: program.view,
			subscriptions: labShellSubscriptions<Model, Message>(program.toShell),
		}).start(container)
	},
})
