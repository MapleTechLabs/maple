// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's props and form, and what makes the form dirty. */
import { V2Source } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Schema, String as Str } from "effect"
import * as Rules from "../../../../page/sources/kit/rules"
import { hasToken } from "../../../../page/sources/kit/shared"
import { RetentionEdit } from "./retention"

export const BusyAction = Schema.NullOr(Schema.Literals(["pause", "resume", "roll", "delete"]))
export type BusyAction = typeof BusyAction.Type

export const SettingsTabProps = Schema.Struct({
	source: V2Source,
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	/** The page clock, for the expiry hint and the retention sentences. */
	nowMs: Schema.Number,
	timeZone: Schema.String,
	hasProfiling: Schema.Boolean,
	/** The page's write in flight: Pause and Resume spin on it. */
	busy: BusyAction,
})
export type SettingsTabProps = typeof SettingsTabProps.Type

export const SettingsTabModel = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	rules: Rules.Model,
	isSaving: Schema.Boolean,
	retention: RetentionEdit,
	/** A retention pick reads the clock again, so its sentence dates from the change. */
	clockMs: Schema.NullOr(Schema.Number),
})
export type SettingsTabModel = typeof SettingsTabModel.Type

/** The form built from `source`, as the Foldkit page's `settingsOf`. */
export const formOf = (source: V2Source, hasProfiling: boolean) => ({
	name: source.name,
	description: source.description ?? "",
	rules: Rules.init(source, hasProfiling),
	isSaving: false,
})

/** The form differs from the source it was built from: the save bar shows. */
export const isFormDirty = (model: SettingsTabModel): boolean => {
	const base = model.rules.existing
	if (base === null) return false
	return (
		model.name !== base.name ||
		model.description !== (base.description ?? "") ||
		(hasToken(base) && Rules.isRulesDirty(model.rules))
	)
}

/** The save is allowed: a name, and valid rules on a token source. */
export const isFormValid = (model: SettingsTabModel, source: V2Source): boolean =>
	Str.trim(model.name).length > 0 && (!hasToken(source) || Rules.rulesOutcome(model.rules).valid)
