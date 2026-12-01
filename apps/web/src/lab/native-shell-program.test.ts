// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A native page hosted by the shell lab: its reports reach the real shell's top bar and toasts.
import { Html } from "@effect/ui/html"
import { Array as Arr, Option, Schema } from "effect"
import { expect, given, Mount, role, scene, selector, Subscription } from "foldkit/scene"
import { describe, expect as expectValue, it } from "vitest"
import { nativePageProps } from "../native/context"
import { defineNativePage, nativeTopbar } from "../native/island"
import type { IslandReport } from "../native/outbox"
import * as Toast from "@maple/views/ui/toast"
import { AppRoute } from "../route"
import { Message as ShellMessage } from "../shell/message"
import { MeasureSidebarOverflow } from "../shell/mounts"
import { shellLabHref, shellLabProgram } from "./native-shell-program"

const TestProps = nativePageProps({ recommendationKey: Schema.String })

const TestPage = Html.component({
	name: "ShellLabTestPage",
	props: TestProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({ init: () => ({}), update: {}, view: (h) => h.div })

const TopbarProps = Schema.Struct({ label: Schema.String })
const TestTopbar = Html.component({
	name: "ShellLabTestTopbar",
	props: TopbarProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({ init: () => ({}), update: {}, view: (h) => h.div })

const page = defineNativePage("ShellLabTest", TestPage, {
	routes: ["Recommendation"],
	key: (route) => route.recommendationKey,
	propsSchema: TestProps,
	props: (route, envelope) => ({ recommendationKey: route.recommendationKey, ...envelope }),
	breadcrumbs: [{ label: "Ingestion", href: "/settings?tab=ingestion" }, { label: "Loading…" }],
	topbar: nativeTopbar(TestTopbar, TopbarProps),
})

const state = {
	path: "/lab/test",
	items: ["open", "failed"] as const,
	item: "open" as const,
	data: "demo" as const,
}

const program = shellLabProgram(page, {
	route: AppRoute.Recommendation({ recommendationKey: "rec_1" }),
	orgId: "org_lab",
	state,
})

const entered = program.init({
	shell: { isMobile: false, theme: "dark", pinnedNamespaces: {}, dashboardFavorites: [] },
	maybeOrgId: Option.none(),
})

/** One report of the page, as the island's Mount sends it. */
const islandReport = (report: IslandReport) => ({ _tag: "Reported" as const, report })

/** The same report lifted to the lab, as the island's slot wraps it. */
const reported = (report: IslandReport) =>
	program.Message.GotPageMessage({
		message: {
			_tag: "ShellLabTest",
			key: "rec_1",
			orgId: "org_lab",
			instance: 0,
			message: islandReport(report),
		},
	})

/** The shell's and the toast regions' own Mounts, settled as the browser would. */
const shellMounted = [
	Mount.resolve(MeasureSidebarOverflow, ShellMessage.MeasuredSidebarOverflow()),
	Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
	Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
] as const

const islandMount = { name: "RunNativePage:ShellLabTest" }
const topbarMount = { name: "RunNativeTopbar:ShellLabTest" }
const breadcrumbs = role("navigation", { name: "breadcrumb" })

describe("native shell lab", () => {
	it("enters the page in the shell and asks for the app's resources, as the root does", () => {
		expectValue(entered.model.page?._tag).toBe("ShellLabTest")
		expectValue(Arr.map(entered.commands ?? [], (command) => command.name)).toContain(
			"CaptureNativeResources",
		)
	})

	it("shows the page's reported trail and top bar controls in the shell's top bar", () => {
		scene(
			{ update: program.update, view: program.view },
			given(entered.model),
			...shellMounted,
			expect(breadcrumbs).toContainText("Loading…"),
			expect(selector('[data-native-page="ShellLabTest"]')).toExist(),
			Mount.resolve(
				islandMount,
				islandReport({
					_tag: "Breadcrumbs",
					entries: [
						{ label: "Ingestion", href: "/settings?tab=ingestion" },
						{ label: "Recommendation #3" },
					],
				}),
			),
			expect(breadcrumbs).toContainText("Recommendation #3"),
			expect(selector("[data-native-topbar]")).toBeAbsent(),
			Subscription.emit(reported({ _tag: "Topbar", json: JSON.stringify({ label: "Copy" }) })),
			expect(selector('header [data-native-topbar="ShellLabTest"]')).toHaveAttr(
				"data-native-props",
				JSON.stringify({ label: "Copy" }),
			),
			Mount.resolve(topbarMount, { _tag: "DeliveredIslandEvent" }),
		)
	})

	it("shows a toast the page raises", () => {
		const step = program.update(
			entered.model,
			reported({
				_tag: "Toast",
				toast: { type: "success", title: "Mapping copied", description: "" },
			}),
		)
		expectValue(Arr.map(step.model.toasts.toasts, (toast) => toast.title)).toEqual(["Mapping copied"])
	})

	it("links each state and the data mode, keeping the other", () => {
		expectValue(shellLabHref(state, { data: "worst" })).toBe("/lab/test?item=open&data=worst")
		expectValue(shellLabHref({ ...state, data: "worst" }, { item: "failed" })).toBe(
			"/lab/test?item=failed&data=worst",
		)
		scene(
			{ update: program.update, view: program.view },
			given(entered.model),
			...shellMounted,
			expect(role("link", { name: "open" })).toHaveAttr("aria-current", "page"),
			expect(role("link", { name: "Worst case" })).toHaveAttr("href", "/lab/test?item=open&data=worst"),
			Mount.resolve(islandMount, islandReport({ _tag: "Blocking", isBlocking: false })),
		)
	})
})
