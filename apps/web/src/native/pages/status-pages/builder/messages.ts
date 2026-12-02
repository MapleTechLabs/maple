// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The new page builder's messages, and the Commands that answer with them. */
import { Command, UiSchema } from "@effect/ui"
import {
	StatusPagePreviewParams,
	V2StatusPage,
	V2StatusPageCreateParams,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import {
	StatusPagePublicSnapshot,
	StatusPageThemeAppearance,
	StatusPageThemePreset,
	statusPageOrgKey,
} from "@maple/domain/status-page"
import { UptimeMonitorKind } from "@maple/primitives"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Duration, Effect, Schema } from "effect"
import { trackProduct } from "../../../../data/analytics"
import { saveMonitor } from "../../../../page/kit/uptime/commands"
import { ComponentTextField } from "../../../../page/status-pages/shared/form"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { MonitorsTag } from "../../../queries/alerts-core"
import { UptimeMonitorsTag } from "../../../queries/alerts"
import { StatusPagesTag } from "../../../queries/status-pages"
import { createPage, previewPage, setCustomDomain } from "../api"
import { PreviewScheme } from "../preview-model"
import { monitorPayloadFor, PickerMessage } from "../shared/picker"
import { SubmitMode } from "./state"

/** How long the builder waits after the last edit before it asks for a new preview. */
export const PREVIEW_DEBOUNCE_MS = 400

export const BuilderMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ComputedOrgKey: { orgKey: Schema.String },
	/** The monitors read answered: the first answer seeds the list. */
	ChangedMonitors: {},
	ClickedRetry: {},
	ChangedName: { value: Schema.String },
	BlurredName: {},
	ChangedSlug: { value: Schema.String },
	ChangedCustomDomain: { value: Schema.String },
	/** A row's head: opens it in place, or closes it when open. */
	ClickedRow: { key: Schema.String },
	ChangedRowField: { field: ComponentTextField, value: Schema.String },
	ToggledRowUptime: {},
	/** The open row's Group search changed. */
	SearchedGroup: { query: Schema.String },
	/** The open row's Group picked or created, `""` for none. */
	PickedGroup: { group: Schema.String },
	ClickedRemoveRow: { key: Schema.String },
	/** A grip drag let go over `index`, the slot within the row's group. */
	DroppedRow: { key: Schema.String, index: Schema.Number },
	/** A group's grip let go over `index` among the groups (`null` is "No group"). */
	DroppedGroup: { group: Schema.NullOr(Schema.String), index: Schema.Number },
	/** ArrowUp (-1) or ArrowDown (1) on a group's grip. */
	PressedMoveGroup: { group: Schema.NullOr(Schema.String), offset: Schema.Number },
	/** ArrowUp (-1) or ArrowDown (1) on a row's grip. */
	PressedMoveRow: { key: Schema.String, offset: Schema.Number },
	ClickedAddComponents: {},
	/** Escape, the backdrop, the close button or Cancel on the Add sheet. */
	RequestedCloseAddSheet: {},
	GotAddPickerMessage: { message: PickerMessage },
	ClickedSubmitAdd: {},
	SucceededCreateMonitor: { session: Schema.Number, monitor: V2UptimeMonitor },
	FailedCreateMonitor: { session: Schema.Number, failure: LoadFailure },
	PickedPreset: { preset: StatusPageThemePreset },
	PickedAppearance: { appearance: StatusPageThemeAppearance },
	PickedPreviewScheme: { scheme: PreviewScheme },
	ElapsedPreviewDebounce: { generation: Schema.Number },
	SucceededFetchPreview: {
		generation: Schema.Number,
		draft: StatusPagePreviewParams,
		snapshot: StatusPagePublicSnapshot,
	},
	FailedFetchPreview: { generation: Schema.Number, failure: LoadFailure },
	ClickedSubmit: { mode: SubmitMode },
	SucceededCreate: { mode: SubmitMode, page: V2StatusPage },
	FailedCreate: { mode: SubmitMode, failure: LoadFailure },
	/** The custom domain asked for, set on the page just created: its hostname, or why it failed. */
	CompletedSetCustomDomain: {
		page: V2StatusPage,
		hostname: Schema.NullOr(Schema.String),
		failure: Schema.NullOr(LoadFailure),
	},
})
export type BuilderMessage = typeof BuilderMessage.Type

export const ReadBuilderClock = Command.make("statusPageBuilder/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => BuilderMessage.ReadClock({ nowMs })),
)

/** The org's address key (`statusPageOrgKey`, a SHA-256 digest), off the update path. */
export const ComputeBuilderOrgKey = Command.make(
	"statusPageBuilder/ComputeOrgKey",
	{ args: { orgId: Schema.String } },
	({ orgId }) => Effect.map(statusPageOrgKey(orgId), (orgKey) => BuilderMessage.ComputedOrgKey({ orgKey })),
)

/** The pause after an edit before the preview is asked for again. */
export const WaitBuilderPreview = Command.make(
	"statusPageBuilder/WaitPreview",
	{ args: { generation: Schema.Number }, mode: "switch" },
	({ generation }) =>
		Effect.as(
			Effect.sleep(Duration.millis(PREVIEW_DEBOUNCE_MS)),
			BuilderMessage.ElapsedPreviewDebounce({ generation }),
		),
)

/** The snapshot the draft would publish, with its monitors' real history; writes nothing. */
export class FetchBuilderPreview extends Command.Service<FetchBuilderPreview>()("statusPageBuilder/Preview", {
	args: { generation: Schema.Number, draft: StatusPagePreviewParams },
	success: BuilderMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ generation, draft }) =>
					previewPage(draft).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (snapshot) =>
								BuilderMessage.SucceededFetchPreview({ generation, draft, snapshot }),
							onFailure: (failure) =>
								BuilderMessage.FailedFetchPreview({ generation, failure }),
						}),
					),
		),
	)
}

/** A new HTTP check for a pasted URL, with the uptime form's defaults; the monitors are read again. */
export class CreateBuilderMonitor extends Command.Service<CreateBuilderMonitor>()(
	"statusPageBuilder/CreateMonitor",
	{
		args: { session: Schema.Number, url: Schema.String },
		success: BuilderMessage,
		invalidates: () => [MonitorsTag, UptimeMonitorsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ session, url }) =>
					saveMonitor(null, monitorPayloadFor(url)).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (monitor) =>
								BuilderMessage.SucceededCreateMonitor({ session, monitor }),
							onFailure: (failure) => BuilderMessage.FailedCreateMonitor({ session, failure }),
						}),
					),
		),
	)
}

/** Creates the page with its components in one write; `publish` makes it public at once. */
export class CreateBuilderPage extends Command.Service<CreateBuilderPage>()("statusPageBuilder/CreatePage", {
	args: { mode: SubmitMode, payload: V2StatusPageCreateParams },
	success: BuilderMessage,
	invalidates: () => [StatusPagesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ mode, payload }) =>
					createPage(payload).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (page) => BuilderMessage.SucceededCreate({ mode, page }),
							onFailure: (failure) => BuilderMessage.FailedCreate({ mode, failure }),
						}),
					),
		),
	)
}

/** The custom domain typed in the builder, set on the page it just created. */
export class SetBuilderCustomDomain extends Command.Service<SetBuilderCustomDomain>()(
	"statusPageBuilder/SetCustomDomain",
	{ args: { page: V2StatusPage, hostname: Schema.String }, success: BuilderMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ page, hostname }) =>
					setCustomDomain(page.id, hostname).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (domain) =>
								BuilderMessage.CompletedSetCustomDomain({
									page,
									hostname: domain.hostname,
									failure: null,
								}),
							onFailure: (failure) =>
								BuilderMessage.CompletedSetCustomDomain({ page, hostname: null, failure }),
						}),
					),
		),
	)
}

/** A created page is the `status_page_created` product event. */
export class TrackPageCreated extends Command.Service<TrackPageCreated>()(
	"statusPageBuilder/TrackCreated",
	{},
) {
	static readonly layer = this.toLayer(() => trackProduct("status_page_created"))
}

/** A monitor created from the picker is the `uptime_monitor_created` product event. */
export class TrackBuilderMonitorCreated extends Command.Service<TrackBuilderMonitorCreated>()(
	"statusPageBuilder/TrackMonitorCreated",
	{ args: { kind: UptimeMonitorKind } },
) {
	static readonly layer = this.toLayer(({ kind }) => trackProduct("uptime_monitor_created", { kind }))
}

/** Focus back on a control once the list redraws (a moved row's grip, the refused address). */
export class FocusBuilderField extends Command.Service<FocusBuilderField>()("statusPageBuilder/Focus", {
	args: { id: Schema.String },
	mode: "switch",
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.sync(() => {
			document.getElementById(id)?.focus()
		}),
	)
}
