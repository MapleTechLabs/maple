import * as Animation from "@foldkit/ui/animation"
import { Option } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { Command, Mount, click, expect, given, role, scene, selector, withViewInputs } from "foldkit/scene"
import { describe, expect as expectVitest, test } from "vitest"
import { dashboardPage } from "../page/kit/dashboard-page"
import * as Dialog from "@maple/views/ui/dialog"
import { NATIVE_FILTER_RAIL_ATTRIBUTE, NATIVE_RIGHT_RAIL_ATTRIBUTE } from "@maple/views/ui/page-rails"
import { Message } from "./message"
import { init, type Model, openRailOf } from "./model"
import { MeasureSidebarOverflow } from "./mounts"
import { routeChanged, update } from "./update"
import { frameView } from "./view"

// The page rails below `lg`: lifted out of the body into sheets the top bar opens.

const flags = { isMobile: true, theme: "dark", pinnedNamespaces: {}, dashboardFavorites: [] } as const

const signedIn = (overrides: Partial<Model> = {}): Model => ({
	...init({ ...flags, isFilterCollapsed: true }),
	maybeOrgId: Option.some("org_parity"),
	hasRequestedSidebarData: true,
	...overrides,
})

/** The frame around a page with a filter rail and a context rail, as `dashboardPage` renders them. */
const view = (model: Model, h: HtmlBuilder<Message>) =>
	withViewInputs(frameView, {
		currentPath: "/services",
		breadcrumbs: [{ label: "Services" }],
		page: () =>
			dashboardPage(
				h,
				{ filters: h.p([], ["Health filter"]), rightPanel: h.p([], ["Deploy context"]) },
				[h.p([], ["Service rows"])],
			),
		topbarActions: () => null,
	})()(model, h)

/** A settings-style page whose filter slot holds a nav, named by `filtersLabel`. */
const settingsView = (model: Model, h: HtmlBuilder<Message>) =>
	withViewInputs(frameView, {
		currentPath: "/settings",
		breadcrumbs: [{ label: "Settings" }],
		page: () =>
			dashboardPage(h, { filtersLabel: "Settings", filters: h.p([], ["Members tab"]) }, [
				h.p([], ["General"]),
			]),
		topbarActions: () => null,
	})()(model, h)

/** An Effect UI page's island element below `lg`, marked with the rails the page reported. */
const nativeView = (model: Model, h: HtmlBuilder<Message>) =>
	withViewInputs(frameView, {
		currentPath: "/users",
		breadcrumbs: [{ label: "Users" }],
		page: () =>
			h.div(
				[
					h.DataAttribute("native-page", "UsersList"),
					h.Attribute(NATIVE_FILTER_RAIL_ATTRIBUTE, ""),
					h.Attribute(NATIVE_RIGHT_RAIL_ATTRIBUTE, ""),
				],
				[],
			),
		topbarActions: () => null,
	})()(model, h)

const filtersDialog = role("dialog", { name: "Filters" })
const openFilters = role("button", { name: "Open filters" })

const openedFilters = () => [
	click(openFilters),
	Mount.resolve(Dialog.MountDialog, Dialog.Message.CompletedMountDialog()),
	Command.resolve(Animation.WaitForPaint, Animation.Message.CompletedWaitForPaint({ generation: 1 })),
	Command.resolve(Animation.WaitForAnimationSettled, Animation.Message.EndedAnimation({ generation: 1 })),
]

describe("page rails below lg", () => {
	test("the rails leave the body; the top bar gets a trigger for each", () => {
		scene(
			{ update, view },
			given(signedIn()),
			expect(selector('[data-slot="page-filter-sidebar"]')).toBeAbsent(),
			expect(selector('[data-slot="page-right-sidebar"]')).toBeAbsent(),
			expect(role("button", { name: "Open context" })).toExist(),
			expect(openFilters).toExist(),
			expect(filtersDialog).toBeAbsent(),
		)
	})

	test("Open filters shows the page's filter rail in a left sheet", () => {
		scene(
			{ update, view },
			given(signedIn()),
			...openedFilters(),
			expect(filtersDialog).toExist(),
			expect(filtersDialog).toContainText("Health filter"),
			expect(selector('[data-slot="sheet-popup"]')).toHaveAttr("data-open", ""),
		)
	})

	test("a rail named by filtersLabel names its trigger and sheet after it", () => {
		scene(
			{ update, view: settingsView },
			given(signedIn()),
			expect(openFilters).toBeAbsent(),
			click(role("button", { name: "Open settings" })),
			Mount.resolve(Dialog.MountDialog, Dialog.Message.CompletedMountDialog()),
			Command.resolve(
				Animation.WaitForPaint,
				Animation.Message.CompletedWaitForPaint({ generation: 1 }),
			),
			Command.resolve(
				Animation.WaitForAnimationSettled,
				Animation.Message.EndedAnimation({ generation: 1 }),
			),
			expect(role("dialog", { name: "Settings" })).toContainText("Members tab"),
		)
	})

	test("at lg and up the rails stay inline and no trigger is drawn", () => {
		scene(
			{ update, view },
			given(signedIn({ isMobile: false, isFilterCollapsed: false })),
			Mount.resolve(MeasureSidebarOverflow, Message.MeasuredSidebarOverflow()),
			expect(selector('[data-slot="page-filter-sidebar"]')).toContainText("Health filter"),
			expect(openFilters).toBeAbsent(),
		)
	})

	test("a native page's rails get the same triggers, and the page draws the sheets", () => {
		scene(
			{ update, view: nativeView },
			given(signedIn()),
			expect(openFilters).toExist(),
			expect(role("button", { name: "Open context" })).toExist(),
			expect(selector('[data-native-page="UsersList"]')).toExist(),
			click(openFilters),
			Command.resolve(
				Animation.WaitForPaint,
				Animation.Message.CompletedWaitForPaint({ generation: 1 }),
			),
			Command.resolve(
				Animation.WaitForAnimationSettled,
				Animation.Message.EndedAnimation({ generation: 1 }),
			),
			// The shell holds the sheet open; the island's page draws it, so the shell draws none.
			expect(filtersDialog).toBeAbsent(),
		)
	})

	test("the open rail reaches a native page below lg, and its close request closes it", () => {
		const open = update(signedIn(), Message.ClickedOpenFilters()).model
		expectVitest(openRailOf(open)).toBe("filters")
		expectVitest(openRailOf(update(signedIn(), Message.ClickedOpenContext()).model)).toBe("right")
		expectVitest(openRailOf({ ...open, isFilterCollapsed: false })).toBeNull()
		expectVitest(openRailOf(update(open, Message.ClosedRailSheets()).model)).toBeNull()
	})

	test("a search change keeps the sheet open; another page closes it", () => {
		const open = update(signedIn(), Message.ClickedOpenFilters()).model
		expectVitest(routeChanged(true)(open).model.filterSheet.isOpen).toBe(true)
		expectVitest(routeChanged(false)(open).model.filterSheet.isOpen).toBe(false)
	})
})
