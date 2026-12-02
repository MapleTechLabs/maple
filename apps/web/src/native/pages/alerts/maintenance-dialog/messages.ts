// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The maintenance window dialog's props, messages, events and the write that saves a window. */
import { AlertRuleId, MaintenanceWeekday } from "@maple/domain/http"
import { V2AlertMaintenanceWindow } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { MatcherField } from "../../../../page/alerts/shared/matcher-fields"
import { SaveRequest, saveMaintenanceWindow } from "../../../../page/alerts/shared/maintenance-windows"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { MaintenanceWindowsTag } from "../../../queries/alerts-hub"
import { SilencesTag } from "../../../queries/alerts-core"
import { ScheduleKind } from "./form"

export const MaintenanceDialogProps = Schema.Struct({
	id: Schema.String,
	open: Schema.Boolean,
	/** The window to edit, `null` for a new one; read at mount (key it per opening). */
	window: Schema.NullOr(V2AlertMaintenanceWindow),
	/** The wall clock when it opened: a new window's defaults and a one-off end are read against it. */
	nowMs: Schema.Number,
	/** The viewer's zone: a new window's, and the one a one-off window reads in. */
	timeZone: Schema.String,
	/** The org's rules, to pick from and to name the picked ones; `null` until they sync. */
	rules: Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
})
export type MaintenanceDialogProps = typeof MaintenanceDialogProps.Type

export const MaintenanceDialogMessage = UiSchema.TaggedEnum({
	RequestedClose: {},
	ChangedName: { value: Schema.String },
	ChangedReason: { value: Schema.String },
	ChangedMatcher: { field: MatcherField, value: Schema.String },
	PickedRule: { value: Schema.String },
	ClickedRemoveRule: { ruleId: AlertRuleId },
	ChangedKind: { kind: ScheduleKind },
	ChangedStartsAt: { value: Schema.String },
	ChangedEndsAt: { value: Schema.String },
	ToggledDay: { day: MaintenanceWeekday },
	ChangedStartTime: { value: Schema.String },
	ChangedDuration: { value: Schema.String },
	PickedZone: { value: Schema.String },
	ToggledExcludeFromBaselines: {},
	ToggledEnabled: {},
	ClickedSave: {},
	SucceededSave: {},
	FailedSave: { message: Schema.String },
})
export type MaintenanceDialogMessage = typeof MaintenanceDialogMessage.Type

export const MaintenanceDialogEvents = UiSchema.TaggedEnum({
	/** Escape, the backdrop, the close button or Cancel. */
	Closed: {},
	/** Saved: the hub says so. */
	Saved: { isNew: Schema.Boolean },
})
export type MaintenanceDialogEvents = typeof MaintenanceDialogEvents.Type

/** Creates the window, or sends the fields an edit changed; its occurrences are silences too. */
export class SaveMaintenanceWindow extends Command.Service<SaveMaintenanceWindow>()(
	"maintenanceDialog/Save",
	{
		args: { request: SaveRequest },
		success: MaintenanceDialogMessage,
		invalidates: () => [MaintenanceWindowsTag, SilencesTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ request }) =>
					saveMaintenanceWindow(request).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => MaintenanceDialogMessage.SucceededSave(),
							onFailure: (failure) =>
								MaintenanceDialogMessage.FailedSave({ message: failure.message }),
						}),
					),
		),
	)
}
