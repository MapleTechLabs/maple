// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Data platform tab: the org's own ClickHouse connection, its schema against the one Maple
 * expects (with a background apply run), and the totals stored there.
 */
import { Command, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { OrgClickHouseSettingsUpsertRequest } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Duration, Effect, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { saveFile } from "../../../kit/save-file"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { ShowToast } from "../../../app-requests"
import {
	ClickHouseApplyStatusTag,
	ClickHouseCollectorConfigTag,
	ClickHouseDiffTag,
	ClickHouseSettingsTag,
	ReadClickHouseApplyStatus,
	ReadClickHouseCollectorConfig,
	ReadClickHouseSchemaDiff,
	ReadClickHouseSettings,
	ReadWarehouseTotals,
} from "../../../queries/settings-data-platform"
import { dataPlatformTabView } from "./view"
import {
	collectorConfigOf,
	DataPlatformTabMessage,
	DataPlatformTabModel,
	DataPlatformTabProps,
	DATA_PLATFORM_TAB_ENTRY,
	draftOf,
	isRunActive,
	savedDraftOf,
	sameDraft,
	settingsOf,
	statusOf,
	trimmed,
} from "./model"
const Msg = DataPlatformTabMessage

export const DataPlatformRead = Schema.Literals(["settings", "diff", "applyStatus", "collectorConfig"])
export type DataPlatformRead = typeof DataPlatformRead.Type

const TAG_OF = {
	settings: ClickHouseSettingsTag,
	diff: ClickHouseDiffTag,
	applyStatus: ClickHouseApplyStatusTag,
	collectorConfig: ClickHouseCollectorConfigTag,
} as const

/** What a write reads again once it lands (a failed write leaves the reads as they are). */
export class RefreshDataPlatform extends Command.Service<RefreshDataPlatform>()("dataPlatform/Refresh", {
	args: { reads: Schema.Array(DataPlatformRead) },
	invalidates: ({ reads }) => Arr.map(reads, (read) => TAG_OF[read]),
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const errorText = (error: unknown) => toLoadFailure(error).message

export class SaveClickHouseConnection extends Command.Service<SaveClickHouseConnection>()(
	"dataPlatform/SaveConnection",
	{ args: { request: OrgClickHouseSettingsUpsertRequest }, success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ request }) =>
					client.orgClickHouseSettings.upsert({ payload: request }).pipe(
						Effect.match({
							onSuccess: () => Msg.SavedConnection(),
							onFailure: (error) => Msg.FailedSave({ error: errorText(error) }),
						}),
					),
		),
	)
}

export class DisconnectClickHouse extends Command.Service<DisconnectClickHouse>()("dataPlatform/Disconnect", {
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.orgClickHouseSettings.delete().pipe(
					Effect.match({
						onSuccess: () => Msg.Disconnected(),
						onFailure: (error) => Msg.FailedDisconnect({ error: errorText(error) }),
					}),
				),
		),
	)
}

export class ApplyClickHouseSchema extends Command.Service<ApplyClickHouseSchema>()(
	"dataPlatform/ApplySchema",
	{ success: Msg },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.orgClickHouseSettings.applySchema().pipe(
					Effect.match({
						onSuccess: (started) =>
							Msg.StartedApply({ isAlreadyRunning: started.status === "already_running" }),
						onFailure: (error) => Msg.FailedApply({ error: errorText(error) }),
					}),
				),
		),
	)
}

/** Downloads the rendered OpenTelemetry Collector YAML file. */
export class DownloadCollectorConfig extends Command.Service<DownloadCollectorConfig>()(
	"dataPlatform/DownloadCollectorConfig",
	{ args: { yaml: Schema.String } },
) {
	static readonly layer = this.toLayer(({ yaml }) => saveFile("collector.yaml", yaml, "application/yaml"))
}

/** The button stays busy until the status poll reports the run. */
export const WaitStartingHandoff = Command.make("dataPlatform/WaitStartingHandoff", {}, () =>
	Effect.as(Effect.sleep(Duration.millis(1500)), Msg.ElapsedStartingHandoff()),
)

export const DataPlatformTabDef = Html.component({
	name: "DataPlatformTab",
	props: DataPlatformTabProps,
	model: DataPlatformTabModel,
	message: DataPlatformTabMessage,
	queries: {
		settings: { query: ReadClickHouseSettings, args: ({ props }) => ({ orgId: props.orgId }) },
		diff: { query: ReadClickHouseSchemaDiff, args: ({ props }) => ({ orgId: props.orgId }) },
		// Read once the cluster is configured.
		applyStatus: {
			query: ReadClickHouseApplyStatus,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.settings) && queries.settings.value.configured
					? { orgId: props.orgId }
					: undefined,
		},
		collectorConfig: {
			query: ReadClickHouseCollectorConfig,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.settings) && queries.settings.value.configured
					? { orgId: props.orgId }
					: undefined,
		},
		usage: { query: ReadWarehouseTotals, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof DataPlatformTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedSave: unknown }>

const toast = (type: "default" | "success" | "error" | "info", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const refresh = (...reads: ReadonlyArray<DataPlatformRead>) => RefreshDataPlatform.make({ reads })

const update: Update = {
	ChangedConnection: ($, { field, value }) =>
		$.evolve({ draft: { ...draftOf($.model, $.queries), [field]: value }, committedOver: null }),
	ChangedPassword: ($, { value }) => $.evolve({ password: value }),
	ChangedAccessClientSecret: ($, { value }) => $.evolve({ accessClientSecret: value }),
	ClickedSave: ($) => {
		if ($.model.isSaving || $.model.isDisconnecting) return $.model
		const draft = draftOf($.model, $.queries)
		const clean = trimmed(draft)
		const request = new OrgClickHouseSettingsUpsertRequest({
			url: clean.url,
			user: clean.user,
			database: clean.database,
			...($.model.password !== "" && { password: $.model.password }),
			...(clean.accessClientId !== "" && { accessClientId: clean.accessClientId }),
			...($.model.accessClientSecret !== "" && {
				accessClientSecret: $.model.accessClientSecret,
			}),
		})
		return $.evolve({ isSaving: true, draft }).run(SaveClickHouseConnection.make({ request }))
	},
	SavedConnection: ($) => {
		const settings = settingsOf($.queries)
		const draft = draftOf($.model, $.queries)
		return $.evolve({
			isSaving: false,
			password: "",
			accessClientSecret: "",
			committedOver: settings === null ? draft : savedDraftOf(settings),
			draft: trimmed(draft),
		}).run(
			refresh("settings", "diff", "collectorConfig"),
			toast("success", "Connection saved and tested"),
		)
	},
	FailedSave: ($, { error }) =>
		$.evolve({ isSaving: false }).run(toast("error", "Connection test failed", error)),
	SettledCommit: ($) => $.evolve({ draft: null, committedOver: null }),
	ClickedDisconnect: ($) => $.evolve({ isDisconnectOpen: true }),
	ClosedDisconnect: ($) => ($.model.isDisconnecting ? $.model : $.evolve({ isDisconnectOpen: false })),
	ClickedConfirmDisconnect: ($) =>
		$.model.isDisconnecting
			? $.model
			: $.evolve({ isDisconnecting: true }).run(DisconnectClickHouse.make({})),
	Disconnected: ($) =>
		$.evolve({
			isDisconnecting: false,
			isDisconnectOpen: false,
			password: "",
			accessClientSecret: "",
			draft: null,
			committedOver: null,
		}).run(refresh("settings", "diff", "collectorConfig"), toast("success", "Disconnected")),
	// The dialog closes either way, after the toast.
	FailedDisconnect: ($, { error }) =>
		$.evolve({ isDisconnecting: false, isDisconnectOpen: false }).run(
			toast("error", "Couldn't disconnect", error),
		),
	ClickedRefreshDiff: ($) => $.run(refresh("diff")),
	ToggledUpToDate: ($) => $.evolve({ showUpToDate: !$.model.showUpToDate }),
	ToggledDrift: ($, { name }) =>
		$.evolve({
			collapsedDrift: $.model.collapsedDrift.includes(name)
				? Arr.filter($.model.collapsedDrift, (entry) => entry !== name)
				: [...$.model.collapsedDrift, name],
		}),
	ClickedReviewApply: ($) => $.evolve({ isApplyOpen: true }),
	// Dismissal waits for the start.
	ClosedApply: ($) => ($.model.isStarting ? $.model : $.evolve({ isApplyOpen: false })),
	ClickedConfirmApply: ($) =>
		$.model.isStarting || isRunActive($.queries)
			? $.model
			: $.evolve({ isStarting: true, isApplyOpen: false }).run(ApplyClickHouseSchema.make({})),
	StartedApply: ($, { isAlreadyRunning }) =>
		$.run(
			refresh("applyStatus"),
			isAlreadyRunning
				? toast("info", "A schema apply is already in progress")
				: toast("default", "Schema apply started"),
			WaitStartingHandoff.make({}),
		),
	FailedApply: ($, { error }) =>
		$.evolve({ isStarting: false }).run(toast("error", "Couldn't start schema apply", error)),
	ElapsedStartingHandoff: ($) => $.evolve({ isStarting: false }),
	TickedApplyPoll: ($) => $.run(refresh("applyStatus")),
	SawRunActive: ($) => $.evolve({ isWatchingRun: true }),
	FinishedRun: ($, { isFailed, error }) =>
		isFailed
			? $.evolve({ isWatchingRun: false }).run(toast("error", "Schema apply failed", error))
			: $.evolve({ isWatchingRun: false }).run(
					refresh("settings", "diff"),
					toast("success", "Schema applied"),
				),
	ClickedDownloadCollectorConfig: ($) => {
		const config = collectorConfigOf($.queries)
		return config === null ? $.model : $.run(DownloadCollectorConfig.make({ yaml: config.yaml }))
	},
	ToggledCollectorConfig: ($) => $.evolve({ showFullCollectorConfig: !$.model.showFullCollectorConfig }),
}

const subscriptions: Impl["subscriptions"] = ($) => {
	const status = statusOf($.queries)
	const isActive = isRunActive($.queries)
	const settings = settingsOf($.queries)
	const fetched = settings === null ? null : savedDraftOf(settings)
	const committedOver = $.model.committedOver
	const draft = $.model.draft
	// Committed edits go once the saved value moves off its base or reaches them.
	const isCommitSettled =
		committedOver !== null &&
		fetched !== null &&
		(!sameDraft(fetched, committedOver) || (draft !== null && sameDraft(fetched, draft)))
	return [
		isActive &&
			Subscription.make("applyPoll", true, () =>
				pollTicks("2 seconds").pipe(Stream.map(() => Msg.TickedApplyPoll())),
			),
		isActive &&
			!$.model.isWatchingRun &&
			Subscription.make("runActive", true, () => Stream.make(Msg.SawRunActive())),
		$.model.isWatchingRun &&
			status !== null &&
			(status.status === "succeeded" || status.status === "failed") &&
			Subscription.make("runFinished", status.status, () =>
				Stream.make(
					Msg.FinishedRun({
						isFailed: status.status === "failed",
						error: status.errorMessage ?? "",
					}),
				),
			),
		isCommitSettled && Subscription.make("commitSettled", true, () => Stream.make(Msg.SettledCommit())),
	]
}

const view: Impl["view"] = (h, model) => dataPlatformTabView(h, { model, props: h.props, queries: h.queries })

export const seededDataPlatformTab = (seed: Partial<DataPlatformTabModel> = {}) =>
	DataPlatformTabDef.make({
		init: () => ({ ...DATA_PLATFORM_TAB_ENTRY, ...seed }),
		update,
		subscriptions,
		view,
	})

export const DataPlatformTab = seededDataPlatformTab()

export const dataPlatformTabLayers = [
	ReadClickHouseSettings.layer,
	ReadClickHouseSchemaDiff.layer,
	ReadClickHouseApplyStatus.layer,
	ReadClickHouseCollectorConfig.layer,
	ReadWarehouseTotals.layer,
	RefreshDataPlatform.layer,
	SaveClickHouseConnection.layer,
	DisconnectClickHouse.layer,
	ApplyClickHouseSchema.layer,
	DownloadCollectorConfig.layer,
] as const
