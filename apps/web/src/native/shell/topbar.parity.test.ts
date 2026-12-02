// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The top bar, held to what the Foldkit shell draws (`shell/view-topbar` `topbar`) for each trail,
// trial, source and rail-trigger case: `__parity__/topbar-<state>.html`. The checklist and Connect are
// their own ports; here both are off, as `topbar` draws them self-hosted on the Sources pages.
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import type { NoCardTrial } from "../../page/kit/billing/plan-gating"
import type { Message as ShellMessage } from "../../shell/message"
import { init } from "../../shell/model"
import type { SourceLink } from "../../shell/source-link"
import { type BreadcrumbEntry, topbar } from "../../shell/view-topbar"
import { Topbar } from "./Topbar"

interface State {
	readonly name: string
	readonly isSidebarOpen: boolean
	readonly breadcrumbs: ReadonlyArray<BreadcrumbEntry>
	readonly trial: NoCardTrial | null
	readonly sourceLink: SourceLink | null
	readonly railTriggers: number
}

const trail: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Services", href: "/services" },
	{ label: "checkout-service-with-a-long-name", href: "/services/checkout" },
	{ label: "Traces" },
]

const base: Omit<State, "name"> = {
	isSidebarOpen: true,
	breadcrumbs: trail,
	trial: null,
	sourceLink: null,
	railTriggers: 0,
}

const STATES: ReadonlyArray<State> = [
	{ ...base, name: "trail" },
	{ ...base, name: "collapsed", isSidebarOpen: false },
	{ ...base, name: "title-only", breadcrumbs: [{ label: "Overview", isPageHeading: true }] },
	{ ...base, name: "single", breadcrumbs: [{ label: "Logs" }] },
	{ ...base, name: "trial", trial: { endsAt: 0, daysRemaining: 9 } },
	{ ...base, name: "trial-last-day", trial: { endsAt: 0, daysRemaining: 1 } },
	{ ...base, name: "source", sourceLink: { label: "3 Vercel sources", href: "/sources", source: null } },
	{ ...base, name: "rail-triggers", railTriggers: 2 },
]

describe("top bar parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			const html = await foldkitHtml<ShellMessage>((h) =>
				topbar(
					h,
					{
						...init({
							isMobile: false,
							theme: "dark",
							pinnedNamespaces: {},
							dashboardFavorites: [],
						}),
						isSidebarOpen: state.isSidebarOpen,
					},
					state.breadcrumbs,
					h.div([h.DataAttribute("slot", "page-actions")], []),
					Arr.makeBy(state.railTriggers, (index) =>
						h.span([h.DataAttribute("rail-trigger", String(index))], []),
					),
					false,
					state.sourceLink,
					state.trial,
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/topbar-${state.name}.html`)
		})
		it(`${state.name}: the Effect UI top bar holds it`, async () => {
			const html = await effectUiHtml((h) =>
				Topbar(h, {
					isSidebarOpen: state.isSidebarOpen,
					onToggleSidebar: "toggle",
					breadcrumbs: state.breadcrumbs,
					trial: state.trial,
					sourceLink: state.sourceLink,
					checklist: null,
					connect: null,
					railTriggers: Arr.makeBy(state.railTriggers, (index) =>
						h.span.attrs({ "data-rail-trigger": String(index) }),
					),
					pageActions: h.div.attrs({ "data-slot": "page-actions" }),
				}),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/topbar-${state.name}.html`)
		})
	})
})
