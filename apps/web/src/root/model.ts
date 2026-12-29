import { OrgId } from "@maple/domain"
import { BillingCustomer } from "@maple/domain/http"
import { UiSchema } from "effect/ui"
import { Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Toast from "@maple/views/kit/toast.helpers"
import { RootToastAction } from "../page-context"
import { CustomerSlot } from "../pages/onboarding/model/plan-gate"
import { ClerkSnapshot } from "../platform/clerk"
import { AppRoute } from "../route"
import { SessionTimeRange } from "../route/session-time-range"
import { Breadcrumb, IslandEvent, IslandReport, PageRails, SourceRef } from "../outbox"
import { PreloadState } from "./preload"
import { ShellMessage } from "./shell/message"
import { ShellState } from "./shell/state"

// The native root's state (Effect UI), as the Foldkit root's `model.ts`: the route and session, the
// shell, toasts, and the open page's chrome as it reported it.

/** The session: unknown until resolved (boot splash), then settled. */
export const Session = UiSchema.TaggedEnum({
	Resolving: {},
	SignedOut: {},
	SignedIn: { maybeOrgId: Schema.Option(OrgId) },
})
export type Session = typeof Session.Type

/** clerk-js on `window.Clerk`, in Clerk mode only. */
export const ClerkPhase = UiSchema.TaggedEnum({
	Unused: {},
	Loading: {},
	Loaded: {},
	Failed: { message: Schema.String },
})
export type ClerkPhase = typeof ClerkPhase.Type

/** Loading state of a lazy route chunk for the active route. */
export const PageChunkLoad = UiSchema.TaggedEnum({
	Idle: {},
	Loading: { routeTag: Schema.String },
	Failed: { routeTag: Schema.String, failure: LoadFailure },
})
export type PageChunkLoad = typeof PageChunkLoad.Type

/** The open page as the root keeps it: which instance, and the chrome it reported. */
export const OpenPage = Schema.Struct({
	id: Schema.String,
	/** Page id, instance key and org: names its channels and keys its child. */
	islandKey: Schema.String,
	/** The route it last showed: a parked page keeps drawing from it. */
	route: AppRoute,
	breadcrumbs: Schema.Array(Breadcrumb),
	isBlocking: Schema.Boolean,
	/** What the root asks before leaving while it blocks; `null` when the page asks itself. */
	leavePrompt: Schema.NullOr(Schema.String),
	source: Schema.NullOr(SourceRef),
	/** Its top bar actions' props as JSON; `null` until it reports them. */
	topbar: Schema.NullOr(Schema.String),
	rails: PageRails,
})
export type OpenPage = typeof OpenPage.Type

/** A page toast's action: the instance that raised it and the id it hears back. */
export const PageToastAction = Schema.Struct({ islandKey: Schema.String, actionId: Schema.String })

export const SessionTimeRangeState = Schema.Struct({
	orgId: Schema.String,
	value: SessionTimeRange,
	nowMs: Schema.Number,
	isLoaded: Schema.Boolean,
})

export const RootModel = Schema.Struct({
	route: AppRoute,
	session: Session,
	clerk: ClerkPhase,
	/** The last Clerk emit, Clerk mode only. */
	clerkSnapshot: Schema.NullOr(ClerkSnapshot),
	/** The active org's Autumn customer, Clerk mode only. */
	customer: CustomerSlot,
	/** `maple.billing.selected-plan.<orgId>` per org, read at boot and written as plans settle. */
	knownToRenderApp: Schema.Record(Schema.String, Schema.Boolean),
	/** The window this tab remembers for the org; `nowMs` is when read. */
	sessionTimeRange: Schema.NullOr(SessionTimeRangeState),
	/** `useTimezonePreference().effectiveTimezone`. */
	timeZone: Schema.String,
	/** Sidebar, menus, viewport flags and the shell's boot reads. */
	shell: ShellState,
	toasts: Toast.Model,
	toastActions: Schema.Record(Schema.String, PageToastAction),
	toastRootActions: Schema.Record(Schema.String, RootToastAction),
	page: Schema.NullOr(OpenPage),
	/** Lazy page chunk state for the current route (`Idle` once loaded or when no page owns it). */
	pageChunkLoad: PageChunkLoad,
	/** Revivable pages left recently, newest first: going back finds one as it was left. */
	parked: Schema.Array(OpenPage),
	/** Bumped on entering `/sign-in`: the form remounts empty. */
	signInVisit: Schema.Number,
	/** The command palette, the shortcuts dialog, Connect and the Support channel, open or not. */
	isPaletteOpen: Schema.Boolean,
	isShortcutsOpen: Schema.Boolean,
	isConnectOpen: Schema.Boolean,
	isSupportChannelOpen: Schema.Boolean,
	/** Where a link, Back or Forward (popped) would go while the root asks about unsaved edits. */
	heldUrl: Schema.NullOr(Schema.Struct({ href: Schema.String, isPopped: Schema.Boolean })),
	/** Links under the pointer or focus, waiting out the preload delay. */
	preload: PreloadState,
})
export type RootModel = typeof RootModel.Type

export const RootMessage = UiSchema.TaggedEnum({
	/** The URL changed: a link, Back or Forward, or a navigation the root ran. */
	ChangedUrl: { href: Schema.String },
	/** Back or Forward moved the URL: a page that blocks leaving holds it. */
	PoppedUrl: { href: Schema.String },
	/** An in-app link was clicked (the root pushes it, past the page's guard). */
	ClickedInternalLink: { href: Schema.String },
	SucceededCheckSession: { orgId: OrgId },
	FailedCheckSession: {},
	ChangedSelfHostedSession: {},
	/** The self-hosted sign-in form's token. */
	SignedIn: { token: Schema.String },
	CompletedSaveSessionToken: {},
	CompletedLoadClerk: { snapshot: ClerkSnapshot },
	FailedLoadClerk: { message: Schema.String },
	ChangedClerkSession: { snapshot: ClerkSnapshot },
	ElapsedAuthSettle: {},
	SucceededLoadCustomer: { orgId: Schema.String, customer: BillingCustomer, readAtMs: Schema.Number },
	FailedLoadCustomer: { orgId: Schema.String },
	ElapsedCustomerGrace: { orgId: Schema.String },
	ElapsedTrialRefresh: {},
	LoadedSessionTimeRange: { orgId: Schema.String, value: SessionTimeRange, nowMs: Schema.Number },
	WroteSessionTimeRange: { nowMs: Schema.Number },
	ChangedTimeZonePreference: { timeZone: Schema.String },
	GotShellMessage: { message: ShellMessage },
	GotToastMessage: { message: Toast.Message },
	/** A page (or an onboarding screen) reported something. */
	PageReported: { islandKey: Schema.String, report: IslandReport },
	/** The open page's top bar actions emitted an event for the page. */
	EmittedTopbar: { islandKey: Schema.String, event: IslandEvent },
	ChangedPaletteOpen: { isOpen: Schema.Boolean },
	/** A palette pick that opens a page: the palette closes, then the root navigates. */
	PickedPaletteLink: { href: Schema.String },
	ClosedShortcuts: {},
	/** "Unsaved changes": stay on the page, or leave for the held URL. */
	StayedOnPage: {},
	ConfirmedLeavePage: {},
	ChangedConnectOpen: { isOpen: Schema.Boolean },
	ClosedSupportChannel: {},
	/** The Undo's write: `error` is why the widgets could not be put back. */
	CompletedRestoreDashboardWidgets: { error: Schema.NullOr(Schema.String) },
	/** A link was hovered, focused or touched (`isImmediate`): its route preloads after the delay. */
	IntendedLink: { href: Schema.String, isImmediate: Schema.Boolean },
	EndedLinkIntent: { href: Schema.String },
	ElapsedPreloadDelay: { href: Schema.String, version: Schema.Number, nowMs: Schema.Number },
	/** A lazy page chunk finished loading; `settle` mounts it if the route still wants it. */
	LoadedPageChunk: { routeTag: Schema.String },
	/** A lazy page chunk failed to load; shown when the route still wants it. */
	FailedPageChunk: { routeTag: Schema.String, failure: LoadFailure, isStaleChunk: Schema.Boolean },
	/** The user asked to retry a failed lazy page chunk load. */
	RetriedPageChunk: {},
	/** A Command finished with nothing to report. */
	Completed: {},
})
export type RootMessage = typeof RootMessage.Type
