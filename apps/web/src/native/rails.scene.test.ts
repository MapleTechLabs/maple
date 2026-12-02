// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A native page's rails below `lg`, end to end through the island contract: the page reports its
// rails, the island marks its element, and the shell shows the same trigger a Foldkit page gets.
import { OrgId } from "@maple/domain"
import { Array as Arr, Option } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import {
	expect,
	given,
	Mount,
	role,
	type SceneSimulation,
	scene,
	selector,
	tap,
	withViewInputs,
} from "foldkit/scene"
import { describe, expect as expectVitest, test } from "vitest"
import type { PageContext, PageViewInputs, RailSheetSide } from "../page/contract"
import { enterRoute, type PageSlot, updatePage, viewPage } from "../page/registry"
import { AppRoute } from "../route"
import { Message } from "../shell/message"
import { init, type Model } from "../shell/model"
import { MeasureSidebarOverflow } from "../shell/mounts"
import { update } from "../shell/update"
import { frameView } from "../shell/view"
import { CONTEXT_RAIL, FILTER_RAIL, type PageRails } from "./outbox"

const context: PageContext = { orgId: OrgId.make("org_acme"), pinnedNamespace: null, timeZone: "UTC" }
const flags = { isMobile: true, theme: "dark", pinnedNamespaces: {}, dashboardFavorites: [] } as const

const shellBelowLg: Model = {
	...init({ ...flags, isFilterCollapsed: true }),
	maybeOrgId: Option.some("org_acme"),
	hasRequestedSidebarData: true,
}

/** The users list island after its page reported `rails`. */
const usersIsland = (rails: PageRails): PageSlot => {
	const entered = enterRoute(null, AppRoute.Users({ search: {} }), context, 1).slot
	if (entered === null) throw new Error("the users list is not registered")
	// The island's own message, wrapped as the registry routes it.
	const message = {
		_tag: entered._tag,
		key: entered.key,
		orgId: entered.orgId,
		instance: entered.instance,
		message: { _tag: "Reported", report: { _tag: "Rails", rails } },
	}
	const reported = updatePage(entered, message, context).slot
	if (reported === null) throw new Error("the report dropped the page")
	return reported
}

/** The shell's frame around the island, at the given width. */
const frameAround = (slot: PageSlot, isBelowLg: boolean) => (model: Model, h: HtmlBuilder<Message>) => {
	const inputs: PageViewInputs = { context, isMobile: isBelowLg, isBelowSm: isBelowLg, isBelowLg }
	return withViewInputs(frameView, {
		currentPath: "/users",
		breadcrumbs: [{ label: "Users" }],
		// The island's messages never fire here: no mount runs in a scene.
		page: () => viewPage(h, slot, inputs, () => Message.DismissedMenu()),
		topbarActions: () => null,
	})()(model, h)
}

/** Every mount answered with nothing: the island's and the shell's run no body in a scene. */
const resolveMounts = <M, Msg>(simulation: SceneSimulation<M, Msg>) =>
	Arr.reduce(simulation.mounts, simulation, (current, mount) => Mount.resolve(mount, null)(current))

type VNodeLike = Readonly<{ data?: { attrs?: Record<string, unknown> }; children?: ReadonlyArray<unknown> }>

/** The island element's props attribute, found in a rendered tree. */
const propsAttributeIn = (node: unknown): string | undefined => {
	if (typeof node !== "object" || node === null) return undefined
	const vnode: VNodeLike = node
	const own = vnode.data?.attrs?.["data-native-props"]
	if (typeof own === "string") return own
	return Arr.findFirst(vnode.children ?? [], (child) => propsAttributeIn(child) !== undefined).pipe(
		Option.flatMap((child) => Option.fromUndefinedOr(propsAttributeIn(child))),
		Option.getOrUndefined,
	)
}

const openFilters = role("button", { name: "Open filters" })
const openContext = role("button", { name: "Open context" })

describe("native page rails", () => {
	test("below lg, a reported filter rail gets the shell's Open filters trigger", () => {
		scene(
			{ update, view: frameAround(usersIsland(FILTER_RAIL), true) },
			given(shellBelowLg),
			resolveMounts,
			expect(openFilters).toExist(),
			expect(openContext).toBeAbsent(),
			expect(selector('[data-native-page="UsersList"][data-native-filter-rail=""]')).toExist(),
		)
	})

	test("a context rail gets Open context instead", () => {
		scene(
			{ update, view: frameAround(usersIsland(CONTEXT_RAIL), true) },
			given(shellBelowLg),
			resolveMounts,
			expect(openContext).toExist(),
			expect(openFilters).toBeAbsent(),
		)
	})

	test("at lg and up the island carries no marker, so its markup does not change", () => {
		const desktop = { ...shellBelowLg, isMobile: false, isFilterCollapsed: false }
		scene(
			{ update, view: frameAround(usersIsland(FILTER_RAIL), false) },
			given(desktop),
			Mount.resolve(MeasureSidebarOverflow, Message.MeasuredSidebarOverflow()),
			resolveMounts,
			expect(selector("[data-native-filter-rail]")).toBeAbsent(),
			expect(openFilters).toBeAbsent(),
		)
	})

	test("the open rail reaches the page's props; none is in them while closed", () => {
		const slot = usersIsland(FILTER_RAIL)
		const propsOf = (openRail: RailSheetSide | null) => {
			let json: string | undefined
			scene(
				{
					update: (model: PageSlot) => ({ model }),
					view: (model: PageSlot, h: HtmlBuilder<PageSlot>) =>
						viewPage(h, model, { context, isBelowLg: true, openRail }, () => model),
				},
				given(slot),
				tap((simulation) => {
					json = propsAttributeIn(simulation.html)
				}),
				resolveMounts,
			)
			return json
		}
		expectVitest(propsOf("filters")).toContain("openRail")
		expectVitest(propsOf(null)).not.toContain("openRail")
	})
})
