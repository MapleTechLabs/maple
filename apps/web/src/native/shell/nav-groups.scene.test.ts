// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's nav groups, ported from `shell/nav-groups.scene.test.ts`: a group label folds its rows,
// a folded group keeps the current page's row, one link is the current page, and the collapsed rail
// shows every row. Saving the folded set is the root's (`SaveCollapsedNavGroups`), tested with it.
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { shellNavGroups } from "../../shell/view-nav"
import { NavGroups } from "./NavGroups"
import { NO_TIP } from "./OnCallPill"

const Host = Html.component({
	name: "NavGroupsHost",
	props: Schema.Struct({
		currentPath: Schema.String,
		isSidebarOpen: Schema.Boolean,
		initiallyFolded: Schema.Array(Schema.String),
	}),
	model: Schema.Struct({ folded: Schema.Array(Schema.String) }),
	message: Schema.String,
}).make({
	init: ($) => ({ folded: $.props.initiallyFolded }),
	update: ($, groupId) =>
		$.evolve({
			folded: (folded) =>
				Arr.contains(folded, groupId)
					? Arr.filter(folded, (id) => id !== groupId)
					: [...folded, groupId],
		}),
	view: (h, model) =>
		h.nav.children(
			NavGroups(h, {
				groups: shellNavGroups(null),
				currentPath: h.props.currentPath,
				isSidebarOpen: h.props.isSidebarOpen,
				isMobile: false,
				collapsedNavGroups: model.folded,
				surfaces: null,
				alertsInboxCount: null,
				tip: NO_TIP,
				openSectionMenu: null,
				onToggleGroup: (groupId) => groupId,
				onToggleSectionMenu: (title) => title,
			}),
		),
})

type Props = typeof Host.props.Type

const run = (props: Props, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				steps(yield* HtmlScene.make(Host, props))
			}),
		),
	)

/** A resolved run is a passed one: each `expect` step throws on a failed check. */
const expectScene = (props: Props, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	expect(run(props, steps)).resolves.toBeUndefined()

const at = (currentPath: string, overrides: Partial<Props> = {}): Props => ({
	currentPath,
	isSidebarOpen: true,
	initiallyFolded: [],
	...overrides,
})

const analyze = HtmlLocator.role("button", { name: "Analyze" })
const triage = HtmlLocator.role("button", { name: "Triage" })
const dashboards = HtmlLocator.role("link", { name: "Dashboards" })
const explore = HtmlLocator.role("link", { name: "Explore" })

describe("sidebar groups", () => {
	it("a group label folds its rows and unfolds again", async () => {
		await expectScene(at("/"), (s) =>
			s
				.expect(analyze)
				.toHaveAttribute("aria-expanded", "true")
				.expect(dashboards)
				.toExist()
				.click(analyze)
				.expect(analyze)
				.toHaveAttribute("aria-expanded", "false")
				.expect(dashboards)
				.toBeAbsent()
				.expect(HtmlLocator.role("link", { name: "Errors" }))
				.toExist()
				.click(analyze)
				.expect(dashboards)
				.toExist(),
		)
	})

	it("a folded group read from storage starts folded", async () => {
		await expectScene(at("/", { initiallyFolded: ["triage"] }), (s) =>
			s
				.expect(triage)
				.toHaveAttribute("aria-expanded", "false")
				.expect(HtmlLocator.role("link", { name: "Alerts" }))
				.toBeAbsent(),
		)
	})

	it("folding the group holding the current page keeps only the current page's row", async () => {
		await expectScene(at("/alerts"), (s) =>
			s
				.expect(HtmlLocator.role("link", { name: "Errors" }))
				.toExist()
				.click(triage)
				.expect(triage)
				.toHaveAttribute("aria-expanded", "false")
				.expect(HtmlLocator.role("link", { name: "Alerts" }))
				.toExist()
				.expect(HtmlLocator.role("link", { name: "Errors" }))
				.toBeAbsent()
				.expect(HtmlLocator.role("link", { name: "Review & CI" }))
				.toBeAbsent(),
		)
	})

	it("a folded group on a sub-item's page keeps the section row and that sub-item alone", async () => {
		const logs = HtmlLocator.role("link", { name: "Logs" })
		await expectScene(at("/logs"), (s) =>
			s
				// Open: the tint is the sub-item's, the parent only keeps its weight.
				.expect(logs)
				.toHaveAttribute("data-active", "true")
				.expect(explore)
				.toHaveAttribute("data-active", "child")
				.click(analyze)
				// Still Logs: the section row alone would link to Traces and name no current page.
				.expect(logs)
				.toHaveAttribute("data-active", "true")
				.expect(explore)
				.toHaveAttribute("data-active", "child")
				.expect(HtmlLocator.role("link", { name: "Traces" }))
				.toBeAbsent()
				.expect(dashboards)
				.toBeAbsent(),
		)
	})

	it("one link is the current page: the sub-item, with its group open or folded", async () => {
		const traces = HtmlLocator.role("link", { name: "Traces" })
		// Explore links to `/traces`, the page its Traces sub-item is.
		await expectScene(at("/traces"), (s) =>
			s
				.expect(traces)
				.toHaveAttribute("aria-current", "page")
				.expect(explore)
				.toHaveAttributes({ "data-active": "child", "aria-current": false })
				.click(analyze)
				.expect(traces)
				.toHaveAttribute("aria-current", "page")
				.expect(explore)
				.toHaveAttribute("data-active", "child"),
		)
	})

	it("the collapsed rail shows every row of a folded group and its labels are no tab stops", async () => {
		await expectScene(at("/", { isSidebarOpen: false, initiallyFolded: ["analyze"] }), (s) =>
			s.expect(dashboards).toExist().expect(analyze).toBeAbsent(),
		)
	})
})
