import { InfraSurfaceLiteral } from "@maple/domain/http"
import { V2Source } from "@maple/domain/http/v2"
import type { BillingCustomer } from "@maple/domain/http"
import type { ClerkOrganization, ClerkUser } from "../platform/clerk"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncData } from "foldkit"
import { PopupPosition } from "@maple/views/ui/anchor"
import * as Dialog from "@maple/views/ui/dialog"
import * as Tooltip from "@maple/views/ui/tooltip"
import * as ClerkOrgSwitcher from "./clerk-org-switcher"
import * as Checklist from "./onboarding-checklist"
import * as ConnectPanel from "./connect-panel"
import * as SupportChannel from "./support-channel"
import { PinnedDashboardRow } from "./dashboards-shape"
import * as Palette from "./palette/model"
import { Platform } from "./palette/shortcuts"
import { Menu, Theme } from "./message"
import { type NavAudience, NavSurface } from "./nav"
import { OnCallSnapshot } from "./oncall"
import {
	type InfraSurfaces,
	PENDING_INTEGRATIONS,
	type PresenceProbe,
	probeOf,
	resolveInfraSurfaces,
} from "../data/infra-surfaces"

/** A loader that failed reads as its fallback; the reason is not shown anywhere. */
export const LoadFailure = Schema.Literal("Failed")

export const InfraPresenceData = AsyncData.Schema(Schema.Array(InfraSurfaceLiteral), LoadFailure)
export const DashboardsData = AsyncData.Schema(Schema.Array(PinnedDashboardRow), LoadFailure)
export const NamespacesData = AsyncData.Schema(Schema.Array(Schema.String), LoadFailure)
export const SourcesData = AsyncData.Schema(Schema.Array(V2Source), LoadFailure)
export const OnCallData = AsyncData.Schema(OnCallSnapshot, LoadFailure)

export const OpenMenu = Schema.Struct({ menu: Menu, maybePosition: Schema.Option(PopupPosition) })
export type OpenMenu = typeof OpenMenu.Type

/** Connected integrations: `null` until its status answers; a failed status counts as not connected. */
const IntegrationFlag = Schema.NullOr(Schema.Boolean)
export const Integrations = Schema.Struct({
	cloudflare: IntegrationFlag,
	railway: IntegrationFlag,
	vercel: IntegrationFlag,
	planetscale: IntegrationFlag,
	gcp: IntegrationFlag,
	supabase: IntegrationFlag,
	aws: IntegrationFlag,
})

export const Model = Schema.Struct({
	/** Desktop rail expanded (`SidebarProvider` `open`). */
	isSidebarOpen: Schema.Boolean,
	/** The last toggle came from ⌘B: keyboard toggles snap instead of animating the width. */
	isSidebarToggleInstant: Schema.Boolean,
	/** The mobile nav sheet. */
	isMobileNavOpen: Schema.Boolean,
	/** Below `md` the sidebar is a sheet. */
	isMobile: Schema.Boolean,
	/** The sidebar's own reads (infra presence, integrations, pinned dashboards) were sent for this org. */
	hasRequestedSidebarData: Schema.Boolean,
	/** Below `lg` the page rails are sheets (`PageLayout`'s `useMediaQuery("max-lg")`). */
	isFilterCollapsed: Schema.Boolean,
	/** Below `sm` (`useMediaQuery("max-sm")`), passed to pages that branch on it. */
	isBelowSm: Schema.Boolean,
	/** `PageLayout.FilterSidebar` and `RightSidebar` as sheets, opened from the top bar. */
	filterSheet: Dialog.Model,
	rightSheet: Dialog.Model,
	theme: Theme,
	openMenu: Schema.Option(OpenMenu),
	maybeOrgId: Schema.Option(Schema.String),
	/** `maple.global-namespace.<orgId>` values, read at boot. */
	pinnedNamespaces: Schema.Record(Schema.String, Schema.String),
	/** `maple.dashboards.favorites`. */
	dashboardFavorites: Schema.Array(Schema.String),
	infraPresence: InfraPresenceData.schema,
	integrations: Integrations,
	/** `maple.infra-surfaces.<orgId>`: each org's last settled surfaces, so the sidebar lays out once. */
	rememberedSurfaces: Schema.Record(Schema.String, Schema.Array(NavSurface)),
	dashboards: DashboardsData.schema,
	/** Read only while an alerts page is open; `null` until then. */
	alertsInboxCount: Schema.NullOr(Schema.Number),
	/** The org's schedules and who holds each now, for the footer's on-call pill. */
	onCall: OnCallData.schema,
	/** `maple.sidebar.collapsed-groups`: nav group ids the user folded. */
	collapsedNavGroups: Schema.Array(Schema.String),
	/** The pill's clock: when an on-call event last happened, so ended shifts read as unknown. */
	onCallNowMs: Schema.Number,
	/** When the pill reads again; `null` for an org without schedules. */
	onCallNextReadAtMs: Schema.NullOr(Schema.Number),
	/** The current retry delay; 0 after a good answer. */
	onCallBackoffMs: Schema.Number,
	/** `maple.oncall.no-schedules.<orgId>`: when each org last answered with no schedules. */
	noScheduleOrgs: Schema.Record(Schema.String, Schema.Number),
	namespaces: NamespacesData.schema,
	/** The org's sources, read once a page links to its source (`source-link.ts`). */
	sources: SourcesData.schema,
	/** The self-hosted namespace menu's search query; each opening starts blank. */
	namespaceQuery: Schema.String,
	/** The collapsed rail's tooltips: one Tooltip shared by every rail button. */
	railTooltip: Tooltip.Model,
	/** Clerk: the org switcher (`ClerkOrgSwitcherMenu namespaceScope`). */
	clerkOrgMenu: ClerkOrgSwitcher.Model,
	/** Clerk: the onboarding reward pill in the top bar. */
	checklist: Checklist.Model,
	/** The top bar's Connect popover. */
	connect: ConnectPanel.Model,
	/** Clerk: the shared Slack channel dialog of the Support menu. */
	supportChannel: SupportChannel.Model,
	/** `quota-banner-approaching` in sessionStorage: the approaching-quota banner was dismissed. */
	isQuotaApproachingDismissed: Schema.Boolean,
	/** `maple.ios-app-prompt.dismissed.<userId>`: the users who closed the iPhone app card here. */
	iosPromptDismissedUsers: Schema.Array(Schema.String),
	/** The server serves a newer build than this tab. */
	isAppOutdated: Schema.Boolean,
	/** The command palette and the shortcuts dialog, `null` while unmounted. */
	palette: Schema.NullOr(Palette.Model),
	shortcutsDialog: Schema.NullOr(Dialog.Model),
	/** `detectPlatform`: how the shortcuts dialog spells modifiers. */
	platform: Platform,
})
export type Model = typeof Model.Type

/**
 * What the shell reads from Clerk and Autumn in Clerk mode, passed in by the root; `null`
 * self-hosted.
 */
export type ShellClerk = Readonly<{
	/** Keys what one user dismissed in this browser. */
	maybeUserId: Option.Option<string>
	maybeUser: Option.Option<ClerkUser>
	maybeOrganization: Option.Option<ClerkOrganization>
	memberships: ReadonlyArray<ClerkOrganization>
	customer: BillingCustomer | undefined
	/** When the customer was read: the clock the trial banners and chip count days by. */
	customerReadAtMs: number
	/** What the viewer may do in the active org, once Clerk has read their membership. */
	maybeGrants: Option.Option<Policy.Grants>
}>

/** Holds read access and nothing else: follows the product without operating it. */
const isReadOnly = (grants: Policy.Grants): boolean =>
	Arr.every(grants, (permission) => Policy.permissions[permission].group === "read")

/**
 * Who the shell is drawn for; self-hosted has no Clerk membership, so it is always an operator. A
 * role limited to namespaces is asked first: it holds only read permissions too, but not an analyst's.
 */
export const shellAudience = (clerk: ShellClerk | null): NavAudience => {
	if (clerk === null) return "operator"
	if (Option.exists(clerk.maybeGrants, Policy.isScoped)) return "scoped"
	return Option.exists(clerk.maybeGrants, isReadOnly) ? "analyst" : "operator"
}

/** A rail item's tooltip: right of the item, centred. */
export const initRailTooltip = (): Tooltip.Model =>
	Tooltip.init("shell-rail-tooltip", { side: "right", align: "center" })

export const FILTER_SHEET_ID = "page-filter-sheet"
export const RIGHT_SHEET_ID = "page-right-sheet"

/** A page change starts the page's sheets closed. */
export const initFilterSheet = (): Dialog.Model => Dialog.init(FILTER_SHEET_ID, "sheet")
export const initRightSheet = (): Dialog.Model => Dialog.init(RIGHT_SHEET_ID, "sheet")

/** Persisted shell state, read before the first render (see `main.ts` flags). */
export type ShellFlags = Readonly<{
	/** The `sidebar_state` cookie; absent is open. */
	isSidebarOpen?: boolean
	isMobile: boolean
	isFilterCollapsed?: boolean
	isBelowSm?: boolean
	theme: Theme
	pinnedNamespaces: Readonly<Record<string, string>>
	dashboardFavorites: ReadonlyArray<string>
	collapsedNavGroups?: ReadonlyArray<string>
	noScheduleOrgs?: Readonly<Record<string, number>>
	rememberedSurfaces?: Readonly<Record<string, ReadonlyArray<NavSurface>>>
	isQuotaApproachingDismissed?: boolean
	iosPromptDismissedUsers?: ReadonlyArray<string>
	platform?: Platform
}>

export const init = (flags: ShellFlags): Model => ({
	isSidebarOpen: flags.isSidebarOpen ?? true,
	isSidebarToggleInstant: false,
	isMobileNavOpen: false,
	isMobile: flags.isMobile,
	hasRequestedSidebarData: false,
	isFilterCollapsed: flags.isFilterCollapsed ?? false,
	isBelowSm: flags.isBelowSm ?? false,
	filterSheet: initFilterSheet(),
	rightSheet: initRightSheet(),
	theme: flags.theme,
	openMenu: Option.none(),
	maybeOrgId: Option.none(),
	pinnedNamespaces: flags.pinnedNamespaces,
	dashboardFavorites: flags.dashboardFavorites,
	infraPresence: InfraPresenceData.Idle(),
	integrations: PENDING_INTEGRATIONS,
	rememberedSurfaces: flags.rememberedSurfaces ?? {},
	dashboards: DashboardsData.Idle(),
	alertsInboxCount: null,
	onCall: OnCallData.Idle(),
	collapsedNavGroups: flags.collapsedNavGroups ?? [],
	onCallNowMs: 0,
	onCallNextReadAtMs: null,
	onCallBackoffMs: 0,
	noScheduleOrgs: flags.noScheduleOrgs ?? {},
	namespaces: NamespacesData.Idle(),
	sources: SourcesData.Idle(),
	namespaceQuery: "",
	isAppOutdated: false,
	railTooltip: initRailTooltip(),
	clerkOrgMenu: ClerkOrgSwitcher.init("shell-clerk-org-switcher"),
	checklist: Checklist.init(),
	connect: ConnectPanel.init(),
	supportChannel: SupportChannel.init(),
	isQuotaApproachingDismissed: flags.isQuotaApproachingDismissed ?? false,
	iosPromptDismissedUsers: flags.iosPromptDismissedUsers ?? [],
	palette: null,
	shortcutsDialog: null,
	platform: flags.platform ?? "mac",
})

/** The sidebar's last-hour probe as `resolveInfraSurfaces` reads it; a re-read keeps the last answer. */
export const shellProbe = (model: Model): PresenceProbe => probeOf(model.infraPresence)

/** `useInfraSurfaces()`: the live answer once complete, else the org's remembered set. */
export const shellSurfaces = (model: Model): InfraSurfaces =>
	resolveInfraSurfaces(
		shellProbe(model),
		model.integrations,
		Option.getOrUndefined(
			Option.flatMapNullishOr(model.maybeOrgId, (orgId) => model.rememberedSurfaces[orgId]),
		),
	)

/**
 * The rail sheet the shell holds open below `lg`, which a native page draws itself
 * (`PageViewInputs.openRail`); `null` at `lg` and up or when none is open.
 */
export const openRailOf = (model: Model): "filters" | "right" | null =>
	!model.isFilterCollapsed
		? null
		: model.filterSheet.isOpen
			? "filters"
			: model.rightSheet.isOpen
				? "right"
				: null

/**
 * A native page's rail sheet asked to close (`RequestedRailSheetClose`). The page drew the sheet and
 * plays its exit, so the shell only stops holding it open.
 */
export const closeRailSheets = (model: Model): Model => ({
	...model,
	filterSheet: initFilterSheet(),
	rightSheet: initRightSheet(),
})
