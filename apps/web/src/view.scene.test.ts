import * as Animation from "@foldkit/ui/animation"
import { OrgId } from "@maple/domain"
import { Option, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { fromString as urlFromString } from "foldkit/url"
import { click, Command, expect as expectView, given, Mount, role, scene, text } from "foldkit/scene"
import { describe, expect, test, vi } from "vitest"

// The shell's favorites listener targets `window` at import; the scene never touches it.
vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))
import { Message as AppMessage, type Message } from "./message"
import { ClerkPhase, type Model, Session } from "./model"
import { initCustomer } from "./page/onboarding/plan-gate"
import * as Preload from "./page/preload"
import * as SignIn from "./page/sign-in"
import { AppRoute } from "./route"
import * as Shell from "./shell"
import { MeasureSidebarOverflow } from "./shell/mounts"
import { Message as ShellMessage } from "./shell/message"
import * as Toast from "@maple/views/ui/toast"
import * as Popover from "@maple/views/ui/popover"
import { Message as TimePickerMessage, MountUtcOffset } from "./page/kit/time-range-picker"
import { ResolveThemeColors, ThemeMessage } from "@maple/views/charts/theme-colors"
import { settle, update } from "./update"
import { titleOf, view } from "./view"
import * as TooltipHost from "@maple/views/ui/tooltip-host"

const orgId = Schema.decodeSync(OrgId)("org_acme")
const body = (model: Model, h: HtmlBuilder<Message>) => view(model, h).body

const signedIn = (): Model => ({
	route: AppRoute.Traces({ search: {} }),
	session: Session.SignedIn({ maybeOrgId: Option.some(orgId) }),
	clerk: ClerkPhase.Unused(),
	signIn: SignIn.init(),
	shell: Shell.init({ isMobile: false, theme: "light", pinnedNamespaces: {}, dashboardFavorites: [] }),
	toasts: Toast.init("toasts"),
	toastActions: {},
	toastRootActions: {},
	tooltip: TooltipHost.init("tooltip"),
	page: null,
	pageInstances: 0,
	parkedPages: [],
	onboarding: null,
	clerkSnapshot: null,
	customer: initCustomer(),
	knownToRenderApp: {},
	preload: Preload.init(),
	sessionTimeRange: null,
	timeZone: "UTC",
})

const tracesPage = (): Model => settle(signedIn()).model

/** A page still drawn by Foldkit, whose own state the memoized view must keep showing. */
const serviceMapPage = (): Model =>
	settle({ ...signedIn(), route: AppRoute.ServiceMap({ search: {} }) }).model

/** Another Foldkit page, to navigate away from. */
const agentToolsPage = (): Model =>
	settle({ ...signedIn(), route: AppRoute.AgentSessionTools({ search: {} }) }).model

describe("root view", () => {
	test("a shell route whose page is not up yet shows a page skeleton, never its route tag", () => {
		scene(
			{ update, view: body },
			given(signedIn()),
			Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
			Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
			Mount.resolve(MeasureSidebarOverflow, ShellMessage.MeasuredSidebarOverflow()),
			expectView(role("main", { name: "Loading" })).toExist(),
			expectView(text("Not ported yet")).not.toExist(),
			expectView(role("heading", { name: "Traces" })).not.toExist(),
		)
	})

	test("the memoized page still shows its own state: the time range picker opens", () => {
		scene(
			{ update, view: body },
			given(serviceMapPage()),
			Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
			Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
			Mount.resolve(MeasureSidebarOverflow, ShellMessage.MeasuredSidebarOverflow()),
			Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} })),
			expectView(role("button", { name: "Custom range…" })).not.toExist(),
			click(role("button", { name: /^Last / })),
			Command.resolve(
				Animation.WaitForPaint,
				Animation.Message.CompletedWaitForPaint({ generation: 1 }),
			),
			Command.resolve(
				Animation.WaitForAnimationSettled,
				Animation.Message.EndedAnimation({ generation: 1 }),
			),
			Mount.resolve(Popover.MountPopover, Popover.Message.CompletedMountPopover()),
			Mount.resolve(
				MountUtcOffset,
				TimePickerMessage.ResolvedUtcOffset({ timeZone: "UTC", label: "UTC" }),
			),
			expectView(role("button", { name: "Custom range…" })).toExist(),
		)
	})
})

describe("navigation", () => {
	test("a link draws the page entered at once, before its reads land", () => {
		const url = Option.getOrThrow(urlFromString("http://localhost/service-map"))
		const toServiceMap = update(agentToolsPage(), AppMessage.ChangedUrl({ url }))
		scene(
			{ update, view: body },
			given(toServiceMap.model),
			Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
			Mount.resolve(Toast.PortalToasts, Toast.Message.CompletedPortalToasts()),
			Mount.resolve(MeasureSidebarOverflow, ShellMessage.MeasuredSidebarOverflow()),
			Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} })),
			expectView(role("heading", { name: "Service map" })).toExist(),
			expectView(role("heading", { name: "Agent sessions" })).not.toExist(),
		)
	})
})

describe("tab title", () => {
	test("an open page names the tab, and a route with no page up yet is just Maple", () => {
		expect([
			titleOf(tracesPage()),
			titleOf(signedIn()),
			titleOf({ ...signedIn(), route: AppRoute.NotFound({ path: "/nope" }) }),
		]).toEqual(["Traces · Maple", "Maple", "Page not found · Maple"])
	})
})
