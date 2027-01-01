import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { MeasureCommandList } from "@maple/views/kit/Command"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { LastApiTrace } from "../platform/last-api-trace"
import { CommandPaletteNoDeps, PaletteEvents, PaletteMessage, type PaletteProps } from "./CommandPalette"

const expectPalette = <E>(steps: Effect.Effect<void, E, Scope.Scope>) =>
	Effect.runPromise(Effect.scoped(steps))

const TRACE: LastApiTrace = {
	traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
	method: "POST",
	path: "/internal/query-engine/execute-batch",
	durationMs: 1420,
	status: 200,
}

const NO_RESOURCES = { items: [], unread: [] }
const BASE_PROPS: PaletteProps = {
	orgId: "org_palette",
	dashboards: [
		{
			id: "018f2b3c-4d5e-6f70-8192-a3b4c5d6e7f8",
			name: "Slow queries",
			updated_at: "2026-10-01T00:00:00Z",
		},
	],
	favorites: [],
	theme: "dark",
	visibleFlagged: [],
	audience: "operator",
}

const CUSTOMER_SERVICES = { data: [{ name: "checkout", count: 42 }] }
const DOGFOOD_SERVICES = {
	data: [
		{ name: "maple-api", count: 120 },
		{ name: "slow-worker", count: 10 },
	],
}

describe("CommandPalette: inspect trace for last API request", () => {
	it("omits the action without a trace or in a customer org, and renders link + metadata when Maple self-telemetry is present", async () => {
		await expectPalette(
			Effect.gen(function* () {
				const withoutTrace = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					lastApiTrace: null,
				})
				withoutTrace.expectMount(MeasureCommandList()).loaded("services", DOGFOOD_SERVICES)
				withoutTrace.expect(Locator.text("Inspect trace for last API request")).toBeAbsent()
			}),
		)

		await expectPalette(
			Effect.gen(function* () {
				const customerOrg = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					lastApiTrace: TRACE,
				})
				customerOrg.expectMount(MeasureCommandList()).loaded("services", CUSTOMER_SERVICES)
				customerOrg.expect(Locator.text("Inspect trace for last API request")).toBeAbsent()
			}),
		)

		await expectPalette(
			Effect.gen(function* () {
				const withTrace = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					lastApiTrace: { ...TRACE, status: 503 },
				})
				withTrace.expectMount(MeasureCommandList()).loaded("services", DOGFOOD_SERVICES)
				const option = HtmlLocator.role("option", { name: /Inspect trace for last API request/ })
				withTrace.expect(option).toExist()
				withTrace.expect(option).toHaveAttribute("href", `/traces/${TRACE.traceId}`)
				withTrace.expect(option).toHaveText(/\/internal\/query-engine\/execute-batch/)
				withTrace.expect(option).toHaveText(/503/)
				withTrace.expect(option).toHaveText(/1\.42s/)
			}),
		)
	})

	it("finds the trace action when searching 'slow' or mixed title + endpoint tokens", async () => {
		await expectPalette(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					lastApiTrace: TRACE,
					initialQuery: "slow",
				})
				s.expectMount(MeasureCommandList())
					.loaded("services", DOGFOOD_SERVICES)
					.loaded("resources", NO_RESOURCES)
				s.expect(HtmlLocator.role("option", { name: /Slow queries/ })).toExist()
				s.expect(HtmlLocator.role("option", { name: /Inspect trace for last API request/ })).toExist()
			}),
		)

		await expectPalette(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					lastApiTrace: TRACE,
					initialQuery: "trace for execute batch",
				})
				s.expectMount(MeasureCommandList())
					.loaded("services", DOGFOOD_SERVICES)
					.loaded("resources", NO_RESOURCES)
				s.expect(HtmlLocator.role("option", { name: /Inspect trace for last API request/ })).toExist()
			}),
		)
	})

	it("says it is searching until the services are read, and that they were not when the read failed", () =>
		expectPalette(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					initialQuery: "qqqq",
				})
				s.expectMount(MeasureCommandList())
				s.expect(Locator.text("Searching…")).toExist()
				s.loadFailed("services", toLoadFailure(new Error("The warehouse timed out")))
				s.loaded("resources", NO_RESOURCES)
				s.expect(Locator.text("Couldn't load services")).toExist()
				const rereading = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					initialQuery: "qqqq",
				})
				rereading
					.expectMount(MeasureCommandList())
					.loaded("services", CUSTOMER_SERVICES)
					.loaded("resources", NO_RESOURCES, { waiting: true })
				rereading.expect(Locator.text("Searching…")).toExist()
				const partly = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					initialQuery: "qqqq",
				})
				partly
					.expectMount(MeasureCommandList())
					.loaded("services", CUSTOMER_SERVICES)
					.loaded("resources", { items: [], unread: ["alert rules", "SLOs"] })
				partly
					.expect(Locator.text("Couldn't load alert rules and SLOs, so they are not searched."))
					.toExist()
				const read = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					initialQuery: "qqqq",
				})
				read.expectMount(MeasureCommandList())
					.loaded("services", CUSTOMER_SERVICES)
					.loaded("resources", NO_RESOURCES)
				read.expect(Locator.text("No results for “qqqq”")).toExist()
				read.expect(Locator.text("Couldn't load services")).toBeAbsent()
			}),
		))

	it("says the dashboards were not searched when their list failed to load", () =>
		expectPalette(
			Effect.gen(function* () {
				const props = { ...BASE_PROPS, dashboards: [], initialQuery: "zzzz" }
				const loading = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...props,
					dashboardsUnread: "loading",
				})
				loading.expectMount(MeasureCommandList()).loaded("services", CUSTOMER_SERVICES)
				loading.loaded("resources", NO_RESOURCES).expect(Locator.text("Searching…")).toExist()
				const failed = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...props,
					dashboardsUnread: "failed",
				})
				failed.expectMount(MeasureCommandList()).loaded("services", CUSTOMER_SERVICES)
				failed
					.loaded("resources", NO_RESOURCES)
					.expect(Locator.text("Couldn't load dashboards, so they are not searched."))
					.toExist()
				// An analyst searches dashboards too, but no services.
				const analyst = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...props,
					audience: "analyst",
					dashboardsUnread: "failed",
				})
				analyst.expectMount(MeasureCommandList()).loaded("services", CUSTOMER_SERVICES)
				analyst.expect(Locator.text("Couldn't load dashboards, so they are not searched.")).toExist()
			}),
		))

	it("finds an alert rule, a monitor, an SLO and a status page by name, once something is typed", () =>
		expectPalette(
			Effect.gen(function* () {
				const resources = [
					{ kind: "rule", id: "r1", title: "Checkout errors", href: "/alerts/r1" },
					{ kind: "monitor", id: "m1", title: "Checkout health", href: "/alerts/uptime/m1" },
					{ kind: "slo", id: "s1", title: "Checkout availability", href: "/alerts/slos/s1" },
					{ kind: "status-page", id: "p1", title: "Checkout status", href: "/status-pages/p1" },
				] as const
				const browsing = yield* Story.make(CommandPaletteNoDeps, BASE_PROPS)
				browsing.loaded("services", CUSTOMER_SERVICES)
				const read = Arr.findFirst(browsing.queryInfo, (info) => info.name === "resources")
				expect(Option.getOrThrow(read).args).toBeUndefined()

				const s = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					visibleFlagged: ["/status-pages"],
					initialQuery: "checkout",
				})
				s.expectMount(MeasureCommandList())
					.loaded("services", CUSTOMER_SERVICES)
					.loaded("resources", { items: resources, unread: [] })
				Arr.forEach(resources, ({ title, href }) => {
					s.expect(HtmlLocator.role("option", { name: title })).toHaveAttribute("href", href)
				})

				// An org without status pages turned on is not offered one.
				const flagged = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					initialQuery: "checkout",
				})
				flagged
					.expectMount(MeasureCommandList())
					.loaded("services", CUSTOMER_SERVICES)
					.loaded("resources", { items: resources, unread: [] })
				flagged.expect(HtmlLocator.role("option", { name: "Checkout status" })).toBeAbsent()
			}),
		))

	it("opens a create form, for an operator only", () =>
		expectPalette(
			Effect.gen(function* () {
				const option = HtmlLocator.role("option", { name: "New alert rule" })
				const operator = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					initialQuery: "new alert",
				})
				operator
					.expectMount(MeasureCommandList())
					.loaded("services", DOGFOOD_SERVICES)
					.loaded("resources", NO_RESOURCES)
				operator.expect(option).toExist()
				operator.expect(HtmlLocator.role("option", { name: "New status page" })).toBeAbsent()
				const analyst = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					audience: "analyst",
					initialQuery: "new alert",
				})
				analyst.expectMount(MeasureCommandList()).loaded("services", DOGFOOD_SERVICES)
				analyst.expect(option).toBeAbsent()
			}),
		))

	it("opens the Investigations page, which the sidebar has no row for", () =>
		expectPalette(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					initialQuery: "investigations",
				})
				s.expectMount(MeasureCommandList())
					.loaded("services", DOGFOOD_SERVICES)
					.loaded("resources", NO_RESOURCES)
				s.expect(HtmlLocator.role("option", { name: "Investigations" })).toExist()
			}),
		))

	it("emits Navigated on keyboard pick and Closed on direct link click", () =>
		expectPalette(
			Effect.gen(function* () {
				const picked = yield* Story.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					lastApiTrace: TRACE,
				})
				picked
					.loaded("services", DOGFOOD_SERVICES)
					.send(PaletteMessage.PickedEntry({ id: "action:inspect-last-api-trace" }))
					.emitted(PaletteEvents.Navigated({ href: `/traces/${TRACE.traceId}` }))

				const clicked = yield* Story.make(CommandPaletteNoDeps, {
					...BASE_PROPS,
					lastApiTrace: TRACE,
				})
				clicked
					.loaded("services", DOGFOOD_SERVICES)
					.send(PaletteMessage.ClickedEntry({ id: "action:inspect-last-api-trace" }))
					.emitted(PaletteEvents.Closed())
			}),
		))

	it("opens a pasted trace ID on Enter, and closes when its row is clicked", () =>
		expectPalette(
			Effect.gen(function* () {
				const id = "action:open-trace"
				const props = { ...BASE_PROPS, initialQuery: ` ${TRACE.traceId}` }
				const picked = yield* Story.make(CommandPaletteNoDeps, props)
				picked
					.loaded("services", DOGFOOD_SERVICES)
					.send(PaletteMessage.PickedEntry({ id }))
					.emitted(PaletteEvents.Navigated({ href: `/traces/${TRACE.traceId}` }))

				const clicked = yield* Story.make(CommandPaletteNoDeps, props)
				clicked
					.loaded("services", DOGFOOD_SERVICES)
					.send(PaletteMessage.ClickedEntry({ id }))
					.emitted(PaletteEvents.Closed())
			}),
		))
})
