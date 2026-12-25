/**
 * The shell's state as the native root holds it: the sidebar, menus, viewport flags, boot reads and
 * dismissals. The palette, Connect, the reward pill and the Support channel are components that
 * keep their own state; the root only knows whether each is open.
 */
import { InfraSurfaceLiteral } from "@maple/domain/http"
import type { BillingCustomer } from "@maple/domain/http"
import { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { PopupPosition } from "@maple/views/kit/anchor"
import { Array as Arr, Option, Record as Rec, Schema } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import {
	type InfraSurfaces,
	PENDING_INTEGRATIONS,
	type PresenceProbe,
	probeOf,
	resolveInfraSurfaces,
} from "../../data/infra-surfaces"
import type { AiCardGate } from "@maple/domain/billing"
import { RememberedBilling } from "../../kit/billing/remembered-billing"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import type { ClerkOrganization, ClerkUser } from "../../platform/clerk"
import { LastApiTrace } from "../../platform/last-api-trace"
import { FLAGGED_HREFS } from "./palette-entries"
import { PinnedDashboardRow } from "./dashboards-shape"
import { APP } from "@/app"
import { type NavAudience, type NavGroup, NavStatus, NavSurface } from "./nav"
import { OnCallSnapshot } from "./oncall"
import { Platform } from "./shortcuts"
import { Menu } from "../../shell/menu"
import { type ShellFlags, Theme } from "./storage"

/** A loader that failed reads as its fallback; the reason is not shown anywhere. */
const LoadFailure = Schema.Literal("Failed")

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

/** The page rail held open as a sheet below `xl`. */
export const OpenRail = Schema.NullOr(Schema.Literals(["filters", "right"]))
export type OpenRail = typeof OpenRail.Type

/** The page's filter rail and right rail as sheets below `xl`: their dialog ids. */
export const FILTER_SHEET_ID = "page-filter-sheet"
export const RIGHT_SHEET_ID = "page-right-sheet"

export const ShellState = Schema.Struct({
	/** Desktop rail expanded (`SidebarProvider` `open`). */
	isSidebarOpen: Schema.Boolean,
	isMobileNavOpen: Schema.Boolean,
	/** Below `md` the sidebar is a sheet. */
	isMobile: Schema.Boolean,
	/** The sidebar's own reads (infra presence, on call, pinned dashboards) were sent for this org. */
	hasRequestedSidebarData: Schema.Boolean,
	/** Below `xl` the page rails are sheets. */
	isFilterCollapsed: Schema.Boolean,
	isBelowSm: Schema.Boolean,
	openRail: OpenRail,
	theme: Theme,
	openMenu: Schema.Option(OpenMenu),
	maybeOrgId: Schema.Option(Schema.String),
	pinnedNamespaces: Schema.Record(Schema.String, Schema.String),
	dashboardFavorites: Schema.Array(Schema.String),
	infraPresence: InfraPresenceData.schema,
	integrations: Integrations,
	/** The last surfaces read answered in full. A failed lookup or refresh keeps what stands and clears this. */
	isInfraConfirmed: Schema.Boolean,
	/** Each org's last settled surfaces, so the sidebar lays out once. */
	rememberedSurfaces: Schema.Record(Schema.String, Schema.Array(NavSurface)),
	/** The billing answer of each org with a banner or trial chip, drawn until the live one is in. */
	rememberedBilling: Schema.Record(Schema.String, RememberedBilling),
	dashboards: DashboardsData.schema,
	/** Read only while an alerts page is open; `null` until then. */
	alertsInboxCount: Schema.NullOr(Schema.Number),
	/** The Migration row's badge, `null` while there is no row. */
	migrationStatus: Schema.NullOr(NavStatus),
	onCall: OnCallData.schema,
	collapsedNavGroups: Schema.Array(Schema.String),
	/** The pill's clock: when an on-call event last happened, so ended shifts read as unknown. */
	onCallNowMs: Schema.Number,
	/** When the pill reads again; `null` for an org without schedules or while a read is out. */
	onCallNextReadAtMs: Schema.NullOr(Schema.Number),
	onCallBackoffMs: Schema.Number,
	noScheduleOrgs: Schema.Record(Schema.String, Schema.Number),
	namespaces: NamespacesData.schema,
	/** The org's sources, read once a page links to its source. */
	sources: SourcesData.schema,
	/** The self-hosted namespace menu's search query; each opening starts blank. */
	namespaceQuery: Schema.String,
	isQuotaApproachingDismissed: Schema.Boolean,
	iosPromptDismissedUsers: Schema.Array(Schema.String),
	trialOfferDismissedOrgs: Schema.Array(Schema.String),
	/** The server serves a newer build than this tab. */
	isAppOutdated: Schema.Boolean,
	/** The most recent API request's trace for this org, for one-click inspection in the palette. */
	lastApiTrace: Schema.NullOr(LastApiTrace),
	platform: Platform,
})
export type ShellState = typeof ShellState.Type

export const initShell = (flags: ShellFlags): ShellState => ({
	isSidebarOpen: flags.isSidebarOpen ?? true,
	isMobileNavOpen: false,
	isMobile: flags.isMobile,
	hasRequestedSidebarData: false,
	isFilterCollapsed: flags.isFilterCollapsed ?? false,
	isBelowSm: flags.isBelowSm ?? false,
	openRail: null,
	theme: flags.theme,
	openMenu: Option.none(),
	maybeOrgId: Option.none(),
	pinnedNamespaces: flags.pinnedNamespaces,
	dashboardFavorites: flags.dashboardFavorites,
	infraPresence: InfraPresenceData.Idle(),
	integrations: PENDING_INTEGRATIONS,
	isInfraConfirmed: false,
	rememberedSurfaces: flags.rememberedSurfaces ?? {},
	rememberedBilling: flags.rememberedBilling ?? {},
	dashboards: DashboardsData.Idle(),
	alertsInboxCount: null,
	migrationStatus: null,
	onCall: OnCallData.Idle(),
	collapsedNavGroups: flags.collapsedNavGroups ?? [],
	onCallNowMs: 0,
	onCallNextReadAtMs: null,
	onCallBackoffMs: 0,
	noScheduleOrgs: flags.noScheduleOrgs ?? {},
	namespaces: NamespacesData.Idle(),
	sources: SourcesData.Idle(),
	namespaceQuery: "",
	isQuotaApproachingDismissed: flags.isQuotaApproachingDismissed ?? false,
	iosPromptDismissedUsers: flags.iosPromptDismissedUsers ?? [],
	trialOfferDismissedOrgs: flags.trialOfferDismissedOrgs ?? [],
	isAppOutdated: false,
	lastApiTrace: null,
	platform: flags.platform ?? "mac",
})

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

/** Self-hosted has no billing to manage. */
export const canManageBilling = (clerk: ShellClerk | null): boolean =>
	Option.exists(clerk?.maybeGrants ?? Option.none(), (grants) => Policy.can(grants, "billing:manage"))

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

/** The sidebar's last-hour probe as `resolveInfraSurfaces` reads it; a re-read keeps the last answer. */
export const shellProbe = (shell: ShellState): PresenceProbe => probeOf(shell.infraPresence)

/** `useInfraSurfaces()`: the live answer once complete, else the org's remembered set. */
export const shellSurfaces = (shell: ShellState): InfraSurfaces =>
	resolveInfraSurfaces(
		shellProbe(shell),
		shell.integrations,
		Option.getOrUndefined(
			Option.flatMapNullishOr(shell.maybeOrgId, (orgId) => shell.rememberedSurfaces[orgId]),
		),
	)

const NO_SURFACES: ReadonlySet<NavSurface> = new Set()

/** The last-hour probe's answer; `null` while it is first in flight or after it failed. */
export const presenceOf = (shell: ShellState): ReadonlyArray<InfraSurfaceLiteral> | null => {
	const probe = shellProbe(shell)
	return probe === "failed" ? null : probe
}

/** The nav's surfaces: none while pending, every one (`null`) when unknown, else the live set. */
export const surfacesOf = (shell: ShellState): ReadonlySet<NavSurface> | null => {
	const surfaces = shellSurfaces(shell)
	switch (surfaces._tag) {
		case "Pending":
			return NO_SURFACES
		case "Every":
			return null
		case "Only":
			return surfaces.surfaces
	}
}

/** The active org's pinned namespace. */
export const pinnedNamespaceOf = (shell: ShellState): Option.Option<string> =>
	Option.flatMap(shell.maybeOrgId, (orgId) => Rec.get(shell.pinnedNamespaces, orgId))

/** The signed-in user the iPhone card is for: none self-hosted, before Clerk answers, or once closed. */
export const iosPromptUser = (shell: ShellState, clerk: ShellClerk | null): Option.Option<string> =>
	Option.filter(
		clerk === null ? Option.none() : clerk.maybeUserId,
		(userId) => !Arr.contains(shell.iosPromptDismissedUsers, userId),
	)

export const userNameOf = (clerk: ShellClerk | null): string =>
	clerk === null
		? "Root"
		: Option.match(clerk.maybeUser, {
				onNone: () => "User",
				onSome: (user) => user.fullName ?? user.email ?? "User",
			})

export const userImageOf = (clerk: ShellClerk | null): string =>
	clerk === null ? "" : Option.match(clerk.maybeUser, { onNone: () => "", onSome: (user) => user.imageUrl })

/** The Connect button hides on the sources list and the connect flow itself. */
export const hidesTopbarConnect = (currentPath: string): boolean => /^\/sources(\/new)?\/?$/.test(currentPath)

export const canReadDeployments = (clerk: ShellClerk | null) =>
	!isClerkAuthEnabled ||
	(clerk !== null &&
		Option.exists(clerk.maybeOrganization, (organization) => organization.flags.deployments) &&
		Option.exists(clerk.maybeGrants, (grants) => Policy.can(grants, "deployments:read")))

/** Maple AI Alerts is always on; reading its decisions requires `telemetry:read` (self-hosted holds every permission). */
export const canReadSmartAlerts = (
	clerk: Pick<ShellClerk, "maybeGrants"> | null,
	isClerk: boolean = isClerkAuthEnabled,
) =>
	!isClerk ||
	(clerk !== null && Option.exists(clerk.maybeGrants, (grants) => Policy.can(grants, "telemetry:read")))

/**
 * Maple AI Alerts runs for the org and the viewer can read it. Only paying orgs are scored, so the
 * others keep the anomaly alerts and threshold rules that do run for them.
 */
export const hasSmartAlerts = (
	clerk: Pick<ShellClerk, "maybeGrants"> | null,
	aiCardGate: AiCardGate | null,
	isClerk: boolean = isClerkAuthEnabled,
) => canReadSmartAlerts(clerk, isClerk) && aiCardGate === null

/**
 * The nav for the viewer: Security needs `security:manage` (members never see it), Flows the org's
 * `alertFlows` rollout, Deployments the `deployments` rollout and `deployments:read`; self-hosted
 * shows all three. Maple AI Alerts follows `canReadSmartAlerts`. Migration needs the org's `migrations`
 * rollout and a `migrationStatus` to report.
 */
export const shellNavGroups = (
	clerk: ShellClerk | null = null,
	migrationStatus: NavStatus | null = null,
): ReadonlyArray<NavGroup> => {
	const canReadSecurity =
		!isClerkAuthEnabled ||
		(clerk !== null &&
			Option.exists(clerk.maybeGrants, (grants) => Policy.can(grants, "security:manage")))
	const hasAlertFlows =
		!isClerkAuthEnabled ||
		(clerk !== null &&
			Option.exists(clerk.maybeOrganization, (organization) => organization.flags.alertFlows))
	const hasMigrations =
		!isClerkAuthEnabled ||
		(clerk !== null &&
			Option.exists(clerk.maybeOrganization, (organization) => organization.flags.migrations))
	return APP.nav(
		{
			security: canReadSecurity,
			alertFlows: hasAlertFlows,
			smartAlerts: canReadSmartAlerts(clerk),
			deployments: canReadDeployments(clerk),
			migration: hasMigrations ? migrationStatus : null,
		},
		shellAudience(clerk),
	)
}

/**
 * The flagged pages the palette lists: the nav's, and Migration for every org in its rollout. The
 * sidebar shows that row only while there is a migration to follow; the palette also starts one.
 */
export const paletteFlaggedHrefs = (clerk: ShellClerk | null): ReadonlyArray<string> =>
	Arr.flatMap(shellNavGroups(clerk, { label: "", tone: "muted" }), (group) =>
		Arr.flatMap(group.items, (item) =>
			Arr.filter(
				[
					item.href,
					...Arr.flatMap(item.subItems ?? [], (sub) => [
						sub.href,
						...Arr.map(sub.views ?? [], (view) => view.href),
					]),
				],
				(href) => FLAGGED_HREFS.has(href),
			),
		),
	)
