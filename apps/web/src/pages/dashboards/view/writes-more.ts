/** The view's group edits, layout commits and JSON export. */
import { DashboardDocument } from "@maple/domain/http"
import { Command } from "effect/ui"
import { Number as Num, Clock, Effect, Random, Schema, Option } from "effect"
import type { OrgCollections } from "../../../data/collections/org-collections"
import { commitLayouts, generateWidgetId } from "../model/kit/layout"
import { downloadPortable } from "../model/kit/portable"
import { errorMessageOf, mutateDashboard, readDocument } from "../model/kit/store"
import { applySectionEdit, SectionEdit } from "./lib/section-edit"
import { LayoutChange } from "./layout"
import { ViewMessage } from "./messages"
import { NativeToast } from "../../../outbox"

const Target = { orgId: Schema.String, dashboardId: Schema.String }

const withCollections = <A>(
	run: (provide: <B, E>(effect: Effect.Effect<B, E, OrgCollections>) => Effect.Effect<B, E>) => A,
) =>
	Effect.map(Effect.context<OrgCollections>(), (context) =>
		run((effect) => Effect.provideContext(effect, context)),
	)

/** How many fresh ids an edit mints: a new group and its tab, or a new tab. */
const idsNeeded = (edit: SectionEdit): number =>
	edit._tag === "AddSection" ? 2 : edit._tag === "AddTab" ? 1 : 0

/** Groups and tabs: add, rename, reorder, delete, and moving a widget between them. */
export class EditBoardSections extends Command.Service<EditBoardSections>()("dashboard-view/EditSections", {
	args: { ...Target, edit: SectionEdit, savedToast: Schema.optionalKey(NativeToast) },
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			(provide) =>
				({ orgId, dashboardId, edit, savedToast }) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis
						const ids = yield* Effect.forEach(Array.from({ length: idsNeeded(edit) }), () =>
							Effect.map(Random.next, (random) => generateWidgetId(nowMs, random)),
						)
						const queue = { next: 0 }
						const nextId = () => {
							const id = ids[queue.next] ?? generateWidgetId(nowMs, 0)
							queue.next = Num.increment(queue.next)
							return id
						}
						return yield* provide(
							mutateDashboard(orgId, dashboardId, (document, nowIso) =>
								applySectionEdit(edit, document, nowIso, nextId),
							).pipe(
								Effect.mapError((error) => errorMessageOf(error)),
								Effect.result,
								Effect.map((result) =>
									ViewMessage.CompletedWrite({
										result,
										...Option.match(Option.fromUndefinedOr(savedToast), {
											onNone: () => undefined,
											onSome: (savedToast) => ({ savedToast }),
										}),
									}),
								),
							),
						)
					}),
		),
	)
}

/** One commit per finished drag, resize or keyboard drop: only the changed boxes. */
export class UpdateBoardLayouts extends Command.Service<UpdateBoardLayouts>()(
	"dashboard-view/UpdateLayouts",
	{
		args: { ...Target, generation: Schema.Number, layouts: Schema.Array(LayoutChange) },
		success: ViewMessage,
	},
) {
	static readonly layer = this.toLayer(
		withCollections(
			(provide) =>
				({ orgId, dashboardId, generation, layouts }) =>
					provide(
						mutateDashboard(orgId, dashboardId, (document, nowIso) =>
							commitLayouts(document, layouts, nowIso),
						),
					).pipe(
						Effect.mapError((error) => errorMessageOf(error)),
						Effect.result,
						Effect.map((result) => ViewMessage.CompletedLayoutWrite({ generation, result })),
					),
		),
	)
}

/** The board as portable JSON; `snapshot`: a previewed version exports as shown, not the live board. */
export class ExportBoard extends Command.Service<ExportBoard>()("dashboard-view/Export", {
	args: { ...Target, snapshot: Schema.NullOr(DashboardDocument) },
	success: ViewMessage,
}) {
	static readonly layer = this.toLayer(
		withCollections(
			(provide) =>
				({ orgId, dashboardId, snapshot }) =>
					provide(
						snapshot === null ? readDocument(orgId, dashboardId) : Effect.succeed(snapshot),
					).pipe(
						Effect.flatMap(downloadPortable),
						Effect.as(ViewMessage.CompletedExport({ error: null })),
						Effect.catch((error) =>
							Effect.succeed(ViewMessage.CompletedExport({ error: errorMessageOf(error) })),
						),
					),
		),
	)
}
