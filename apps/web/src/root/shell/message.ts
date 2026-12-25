import { UiSchema } from "effect/ui"
import { InfraSurfaceLiteral } from "@maple/domain/http"
import { V2Source } from "@maple/domain/http/v2"
import { PopupPosition } from "@maple/views/kit/anchor"
import { Schema } from "effect"
import { INTEGRATION_IDS } from "../../data/infra-surfaces"
import { LastApiTrace } from "../../platform/last-api-trace"
import { PinnedDashboardRow } from "./dashboards-shape"
import { NavStatus } from "./nav"
import { OnCallSnapshot } from "./oncall"
import { Menu } from "../../shell/menu"

export const Integration = Schema.Literals(INTEGRATION_IDS)

/** What reaches the shell: its controls, keys, viewport changes and the answers of its reads. */
export const ShellMessage = UiSchema.TaggedEnum({
	ClickedSidebarTrigger: {},
	/** ⌘B: snaps instead of animating the width. */
	PressedSidebarShortcut: {},
	/** A page reads the org's surfaces itself (the infra overview, Kubernetes workloads), again when `isRefresh`. */
	RequestedInfraSurfaces: { isRefresh: Schema.Boolean },
	/** A page links to its source: read the org's sources, again when `isRefresh`. */
	RequestedSources: { isRefresh: Schema.Boolean },
	ChangedViewport: { isMobile: Schema.Boolean },
	DismissedMobileNav: {},
	ChangedFilterViewport: { isCollapsed: Schema.Boolean },
	ChangedSmallViewport: { isBelowSm: Schema.Boolean },
	/** The top bar's "Open filters" / "Open context". */
	ClickedOpenFilters: {},
	ClickedOpenContext: {},
	/** A page's rail sheet asked to close: the page draws the sheet, the shell holds it open. */
	ClosedRailSheets: {},
	ClickedMenuTrigger: { menu: Menu },
	DismissedMenu: {},
	MeasuredMenuPopup: { position: PopupPosition },
	PressedMenuKey: { key: Schema.String },
	HoveredMenuItem: { itemId: Schema.String },
	ClickedThemeSwitch: {},
	/** `T` outside fields, or the palette's theme action. */
	PressedThemeKey: {},
	ClickedNamespace: { maybeNamespace: Schema.Option(Schema.String) },
	ChangedNamespaceQuery: { value: Schema.String },
	/** The sidebar's Clerk switcher opened: its namespace list reads. */
	OpenedOrgSwitcher: {},
	ClickedLogOut: {},
	CheckVersion: {},
	CheckedDeployedCommit: { maybeCommit: Schema.Option(Schema.String) },
	ClickedReload: {},
	SucceededLoadInfraSurfaces: {
		orgId: Schema.String,
		maybeSurfaces: Schema.Option(Schema.Array(InfraSurfaceLiteral)),
		integrations: Schema.Record(Integration, Schema.Boolean),
		/** The probe and every status lookup answered: nothing in it stands in for a failure. */
		isComplete: Schema.Boolean,
	},
	FailedLoadInfraSurfaces: { orgId: Schema.String },
	SucceededLoadSources: { orgId: Schema.String, sources: Schema.Array(V2Source) },
	FailedLoadSources: { orgId: Schema.String },
	SucceededLoadDashboards: { orgId: Schema.String, dashboards: Schema.Array(PinnedDashboardRow) },
	FailedLoadDashboards: { orgId: Schema.String },
	/** The Alerts › Inbox count: open incidents nobody has acknowledged. */
	UpdatedAlertsInboxCount: { orgId: Schema.String, count: Schema.Number },
	CheckMigration: {},
	/** Whose turn the org's migration is, or `null` without one to show. */
	UpdatedMigrationStatus: { orgId: Schema.String, status: Schema.NullOr(NavStatus) },
	/** `isFromCache`: the org's fresh "no schedules" answer stood in for the request. */
	SucceededLoadOnCall: {
		orgId: Schema.String,
		snapshot: OnCallSnapshot,
		readAtMs: Schema.Number,
		isFromCache: Schema.Boolean,
	},
	FailedLoadOnCall: { orgId: Schema.String, failedAtMs: Schema.Number },
	/** The pill's next read is due: a handoff, the hourly check off call, or a retry. */
	ElapsedOnCallTimer: { nowMs: Schema.Number },
	/** The tab came back into view or focus. */
	WokeOnCall: { nowMs: Schema.Number },
	/** A page wrote a schedule or an override. */
	ChangedOnCallSchedules: {},
	ClickedNavGroup: { groupId: Schema.String },
	ChangedDashboardFavorites: { favorites: Schema.Array(Schema.String) },
	SucceededLoadNamespaces: { orgId: Schema.String, namespaces: Schema.Array(Schema.String) },
	FailedLoadNamespaces: { orgId: Schema.String },
	ClickedUpdatePaymentMethod: {},
	CompletedOpenCustomerPortal: {},
	FailedOpenCustomerPortal: { message: Schema.String },
	ClickedDismissQuotaBanner: {},
	ClickedDismissTrialOffer: { orgId: Schema.String },
	ClickedDismissIosPrompt: { userId: Schema.String },
	/** `/` outside fields: the page's primary search. */
	PressedFocusSearchKey: {},
	/** Mod+S while the page shows a save bar. */
	PressedSaveShortcut: {},
	/** Opens the root's dialogs: the root answers these before the shell sees them. */
	ClickedSearch: {},
	PressedPaletteShortcut: {},
	PressedShortcutsKey: {},
	ClickedKeyboardShortcuts: {},
	ClickedSupportChannel: {},
	/** The most recent API request's trace recorded for `orgId`, or `null` when cleared. */
	ChangedLastApiTrace: { orgId: Schema.String, trace: Schema.NullOr(LastApiTrace) },
	/** A write finished with nothing to report. */
	Completed: {},
})
export type ShellMessage = typeof ShellMessage.Type

/** Facts the shell reports to the root. */
export const ShellOut = UiSchema.TaggedEnum({
	/** Every integration status answered: a page waiting on the org's surfaces reads now. */
	SettledInfraSurfaces: {},
	/** Clerk: Log out in the user menu (`signOut()`). */
	RequestedSignOut: {},
	/** A failure the shell reports as an error toast (the billing portal not opening). */
	RequestedErrorToast: { title: Schema.String },
	/** A billing mutation succeeded: the customer is re-read. */
	RequestedCustomerRefresh: {},
})
export type ShellOut = typeof ShellOut.Type
