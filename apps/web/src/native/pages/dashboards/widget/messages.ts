// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The widget editor's messages, and the Commands that answer with them. */
import { DashboardDocument, DashboardWidgetSchema } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type { OrgCollections } from "../../../../data/collections/org-collections"
import { errorMessageOf, mutateDashboard } from "../../../../page/dashboards/kit/store"
import { LiveWidgetBoard } from "../../../queries/dashboard-widget"

export const WidgetEditorMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** The board as the live row reads it; `null` when there is no such board. */
	ReceivedBoard: { document: Schema.NullOr(DashboardDocument) },
	MeasuredPreview: { widthPx: Schema.Number },
	ClickedApply: {},
	/** An engine list's lowered query takes a fresh id on Apply. */
	GeneratedListQueryId: { id: Schema.String },
	CompletedSave: { error: Schema.NullOr(Schema.String) },
	ClickedCancel: {},
	/** A navigation the guard held: ask first. */
	BlockedNavigation: { url: Schema.String },
	/** Stay (the dialog's Cancel, Escape or backdrop). */
	ClosedLeaveDialog: {},
	ClickedDiscard: {},
})
export type WidgetEditorMessage = typeof WidgetEditorMessage.Type
const Msg = WidgetEditorMessage

export const ReadWidgetEditorClock = Command.make("widgetEditor/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** A fresh UUID for an engine list's saved query. */
export class GenerateListQueryId extends Command.Service<GenerateListQueryId>()(
	"widgetEditor/GenerateListQueryId",
	{ args: {}, success: WidgetEditorMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			SecureRandom.SecureRandom,
			(random) => () => Effect.map(random.uuidV4(), (id) => Msg.GeneratedListQueryId({ id })),
		),
	)
}

/** The edited widget replaces the stored one; the board is read again once it lands. */
export class SaveDashboardWidget extends Command.Service<SaveDashboardWidget>()(
	"widgetEditor/SaveDashboardWidget",
	{
		args: { orgId: Schema.String, dashboardId: Schema.String, widget: DashboardWidgetSchema },
		success: WidgetEditorMessage,
		invalidates: ({ orgId, dashboardId }) => [LiveWidgetBoard.entry({ orgId, dashboardId })],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<OrgCollections>(),
			(context) =>
				({ orgId, dashboardId, widget }) =>
					mutateDashboard(orgId, dashboardId, (document, nowIso) => ({
						...document,
						widgets: Arr.map(document.widgets, (existing) =>
							existing.id === widget.id ? widget : existing,
						),
						updatedAt: nowIso,
					})).pipe(
						Effect.provideContext(context),
						Effect.match({
							onFailure: (error) => Msg.CompletedSave({ error: errorMessageOf(error) }),
							onSuccess: () => Msg.CompletedSave({ error: null }),
						}),
					),
		),
	)
}
