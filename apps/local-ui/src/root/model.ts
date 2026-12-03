// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Local's root: what it is opened with, what it holds and the messages it folds. */
import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { LocalEnv, Theme } from "../env"
import { RootRequest } from "../native/requests"
import { TimeFormat } from "../page/kit/local-time"
import { Location } from "../route"
import { ProbeOutcome, ServerState } from "../server/state"

/** Read before the first render: where the server is, the URL, the remembered range, the sidebar. */
export const RootProps = Schema.Struct({
	env: LocalEnv,
	/** The fragment the page opened on, without its `#`. */
	hash: Schema.String,
	rememberedRange: Schema.String,
	isSidebarOpen: Schema.Boolean,
	isMobile: Schema.Boolean,
	theme: Theme,
	timeFormat: TimeFormat,
})
export type RootProps = typeof RootProps.Type

export const RootModel = Schema.Struct({
	location: Location,
	/**
	 * Hashes seen in this document, so a detail page's Back returns to where it was opened from.
	 * A reload starts it over.
	 */
	visited: Schema.Array(Schema.String),
	/** The next hash change replaces the last entry (a filter tweak) instead of adding one. */
	isReplacing: Schema.Boolean,
	rememberedRange: Schema.String,
	isSidebarOpen: Schema.Boolean,
	isSidebarOpenMobile: Schema.Boolean,
	/** Below `md` the sidebar is a sheet. */
	isMobile: Schema.Boolean,
	server: Schema.Option(ServerState),
	/** The probe in flight, and a version that retires superseded timers. */
	isProbing: Schema.Boolean,
	probeVersion: Schema.Finite,
	/** The connect button's latch: loud until the first telemetry lands, quiet after. */
	hasIngested: Schema.Boolean,
	isConnectOpen: Schema.Boolean,
	/** The install command tab on the disconnected screen. */
	installMethod: Schema.String,
	/** An empty state asked for the signal presence: the query is watched from then on. */
	isPresenceWanted: Schema.Boolean,
	/** Bumped by a refresh in place, so the next read skips the cached presence. */
	presenceVersion: Schema.Finite,
})
export type RootModel = typeof RootModel.Type

export const RootMessage = UiSchema.TaggedEnum({
	ChangedHash: { hash: Schema.String },
	GotRequest: { request: RootRequest },
	CompletedProbe: { outcome: ProbeOutcome, checkedAtMs: Schema.Finite },
	ElapsedProbeDelay: { version: Schema.Finite },
	ClickedRetryConnection: {},
	ClickedRetryStaleData: {},
	ClickedToggleSidebar: {},
	PressedSidebarShortcut: {},
	/** `/` outside a field: the page's search (`data-shortcut-focus="search"`) takes focus. */
	PressedFocusSearchKey: {},
	ChangedViewport: { isMobile: Schema.Boolean },
	DismissedMobileNav: {},
	ChangedConnectOpen: { open: Schema.Boolean },
	SelectedInstallMethod: { method: Schema.String },
	ChangedColorScheme: { theme: Theme },
})
export type RootMessage = typeof RootMessage.Type
