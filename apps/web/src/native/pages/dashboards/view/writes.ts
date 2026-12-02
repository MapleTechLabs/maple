// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The dashboard view's board writes. Each goes through the org's dashboards collection, so the
 * live board query echoes it; the write answers with `CompletedWrite` (Synced, Behind or why not).
 */
import {
	type DashboardDocument,
	DashboardRefreshIntervalSeconds,
	DashboardVariableSchema,
	defaultWidgetLayout,
	TimeRangeSchema,
} from "@maple/domain/http"
import { Command } from "@effect/ui"
import { createQueryDraft } from "@maple/query-engine/query-builder"
import { makeQueryDataSource } from "@maple/widgets/dashboard"
import { Clock, Effect, Random, Result, Schema } from "effect"
import type { IsoDateTimeString } from "@maple/domain"
import type { OrgCollections } from "../../../../data/collections/org-collections"
import {
	autoLaidOut,
	generateWidgetId,
	withAddedWidget,
	withClone,
	withoutWidget,
} from "../../../../page/dashboards/kit/layout"
import {
	type DocumentFields,
	errorMessageOf,
	mutateDashboard,
	type WriteSync,
} from "../../../../page/dashboards/kit/store"
import { presetById } from "../../../../page/dashboards/view/picker-catalog"
import { deriveDefaultWidgetTitle } from "../../../../page/dashboards/widget/drafts"
import { ViewMessage } from "./messages"

type Mutation = (document: DashboardDocument, nowIso: IsoDateTimeString) => DocumentFields

/** The write's outcome as the message the page settles it with. */
const written = (orgId: string, dashboardId: string, mutation: Mutation) =>
	mutateDashboard(orgId, dashboardId, mutation).pipe(
		Effect.mapError((error) => errorMessageOf(error)),
		Effect.result,
		Effect.map((result) => ViewMessage.CompletedWrite({ result })),
	)

/** The org's collections, captured when the layer is built. */
const withCollections = <A>(
	run: (provide: <B, E>(effect: Effect.Effect<B, E, OrgCollections>) => Effect.Effect<B, E>) => A,
) =>
	Effect.map(Effect.context<OrgCollections>(), (context) =>
		run((effect) => Effect.provideContext(effect, context)),
	)

const Target = { orgId: Schema.String, dashboardId: Schema.String }

/** A write whose whole effect is one mutation of the document. */
const mutationLayer =
	<Args extends { readonly orgId: string; readonly dashboardId: string }>(
		mutation: (args: Args) => Mutation,
	) =>
	(provide: <B, E>(effect: Effect.Effect<B, E, OrgCollections>) => Effect.Effect<B, E>) =>
	(args: Args) =>
		provide(written(args.orgId, args.dashboardId, mutation(args)))

/** The picked range becomes the board's saved range (edit mode only). */
export class SaveBoardTimeRange extends Command.Service<SaveBoardTimeRange>()(
	"dashboard-view/SaveTimeRange",
	{
		args: { ...Target, timeRange: TimeRangeSchema },
		success: ViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(({ timeRange }) => (document, nowIso) => ({
				...document,
				timeRange,
				updatedAt: nowIso,
			})),
		),
	)
}

export class SaveBoardRefreshInterval extends Command.Service<SaveBoardRefreshInterval>()(
	"dashboard-view/SaveRefreshInterval",
	{ args: { ...Target, refreshIntervalSeconds: DashboardRefreshIntervalSeconds }, success: ViewMessage },
) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(({ refreshIntervalSeconds }) => (document, nowIso) => ({
				...document,
				refreshIntervalSeconds,
				updatedAt: nowIso,
			})),
		),
	)
}

export class RenameBoard extends Command.Service<RenameBoard>()("dashboard-view/Rename", {
	args: { ...Target, name: Schema.String },
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(({ name }) => (document, nowIso) => ({ ...document, name, updatedAt: nowIso })),
		),
	)
}

export class SaveBoardTags extends Command.Service<SaveBoardTags>()("dashboard-view/SaveTags", {
	args: { ...Target, tags: Schema.Array(Schema.String) },
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(({ tags }) => (document, nowIso) => ({ ...document, tags, updatedAt: nowIso })),
		),
	)
}

export class SaveBoardVariables extends Command.Service<SaveBoardVariables>()(
	"dashboard-view/SaveVariables",
	{
		args: { ...Target, variables: Schema.Array(DashboardVariableSchema) },
		success: ViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(({ variables }) => (document, nowIso) => ({
				...document,
				variables,
				updatedAt: nowIso,
			})),
		),
	)
}

export class RemoveBoardWidget extends Command.Service<RemoveBoardWidget>()("dashboard-view/RemoveWidget", {
	args: { ...Target, widgetId: Schema.String },
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(
				({ widgetId }) =>
					(document, nowIso) =>
						withoutWidget(document, widgetId, nowIso),
			),
		),
	)
}

/** Every container re-flowed; an empty board is left as it is. */
export class AutoLayoutBoard extends Command.Service<AutoLayoutBoard>()("dashboard-view/AutoLayout", {
	args: Target,
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(
				() => (document, nowIso) =>
					document.widgets.length === 0
						? document
						: {
								...document,
								widgets: autoLaidOut(document.widgets, document.sections ?? []),
								updatedAt: nowIso,
							},
			),
		),
	)
}

/** Dismiss the import notice for everyone: the report leaves the board. */
export class DismissBoardImportReport extends Command.Service<DismissBoardImportReport>()(
	"dashboard-view/DismissImportReport",
	{ args: Target, success: ViewMessage },
) {
	static readonly layer = this.toLayer(
		withCollections(
			mutationLayer(() => (document, nowIso) => {
				const { importReport: _, ...rest } = document
				return { ...rest, updatedAt: nowIso }
			}),
		),
	)
}

/** The id is minted here because it reads the clock and the random source. */
export class CloneBoardWidget extends Command.Service<CloneBoardWidget>()("dashboard-view/CloneWidget", {
	args: { ...Target, widgetId: Schema.String },
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			(provide) =>
				({ orgId, dashboardId, widgetId }) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis
						const random = yield* Random.next
						const newId = generateWidgetId(nowMs, random)
						return yield* provide(
							written(orgId, dashboardId, (document, nowIso) =>
								withClone(document, widgetId, newId, nowIso),
							),
						)
					}),
		),
	)
}

/** What the picker adds: a preset as it ships, or a chart style over one default query. */
const pickedWidget = (pick: { readonly presetId: string | null; readonly chartId: string | null }) => {
	const preset = pick.presetId === null ? undefined : presetById(pick.presetId)
	if (preset !== undefined)
		return { visualization: preset.visualization, dataSource: preset.dataSource, display: preset.display }
	if (pick.chartId === null) return null
	const draft = createQueryDraft(0)
	return {
		visualization: "chart" as const,
		dataSource: makeQueryDataSource({
			resultShape: "timeseries",
			queries: [draft],
			formulas: [],
			comparison: { mode: "none", includePercentChange: true },
		}),
		// A derived title ("Error rate by service.name"), so a fresh chart is never "Untitled".
		display: { chartId: pick.chartId, title: deriveDefaultWidgetTitle([draft]) },
	}
}

export const SectionTarget = Schema.NullOr(Schema.Struct({ sectionId: Schema.String, tabId: Schema.String }))

/** A new id, the type's default size, the next free slot of the target grid. */
export class AddBoardWidget extends Command.Service<AddBoardWidget>()("dashboard-view/AddWidget", {
	args: {
		...Target,
		presetId: Schema.NullOr(Schema.String),
		chartId: Schema.NullOr(Schema.String),
		target: SectionTarget,
	},
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			(provide) =>
				({ orgId, dashboardId, presetId, chartId, target }) =>
					Effect.gen(function* () {
						const picked = pickedWidget({ presetId, chartId })
						if (picked === null)
							return ViewMessage.CompletedWrite({ result: Result.succeed<WriteSync>("Synced") })
						const nowMs = yield* Clock.currentTimeMillis
						const random = yield* Random.next
						const id = generateWidgetId(nowMs, random)
						return yield* provide(
							written(orgId, dashboardId, (document, nowIso) =>
								withAddedWidget(
									document,
									{ id, ...picked, layout: defaultWidgetLayout(picked.visualization) },
									nowIso,
									target,
								),
							),
						)
					}),
		),
	)
}
