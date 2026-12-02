// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * PlanetScale in `/sources/new`'s flow (Effect UI), as `planetscale/integration/flow-planetscale`:
 * authorize (and optionally a metrics token), pick the organization and branches, then Go live.
 * The steps are `planetscale-flow-steps`.
 */
import type { V2PlanetScaleDatabaseList, V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr } from "effect"
import { isExcluded } from "../../../../page/infra-integrations/planetscale/branch-selection"
import { parsePatternList } from "../../../../page/infra-integrations/planetscale/integration/planetscale"
import { derivePlanetScaleSetup } from "../../../../page/infra-integrations/planetscale/setup-steps"
import type { FlowSpec } from "../../sources/connect/flow"
import type { PlanetscaleCardModel } from "./planetscale-model"
import { inventoryCountsOf } from "./planetscale-parts"

/**
 * The picker as the flow draws it: a bound organization seeds it once with the saved binding, as the
 * Foldkit card did when the status answered. Until the picker is touched it follows the status.
 */
export const flowPickerOf = (
	model: PlanetscaleCardModel,
	status: V2PlanetScaleIntegration | null,
): PlanetscaleCardModel =>
	model.isPickerSeeded || status === null || !status.connected || model.selectedOrg !== null
		? model
		: {
				...model,
				selectedOrg: status.organization,
				includeBranches: Field.init(Arr.join(status.scrape_target?.include_branches ?? [], ", ")),
				excludeBranches: Field.init(Arr.join(status.scrape_target?.exclude_branches ?? [], ", ")),
			}

/** The grant can't be used: revoked, or missing read_databases. */
export const isAccessBlocked = (status: V2PlanetScaleIntegration): boolean =>
	status.revoked_at !== null || status.detected_permissions?.readDatabases === false

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
	a.length === b.length && Arr.every(a, (value, index) => value === b[index])

/** The picker differs from the saved binding, so Continue waits for Save. */
export const hasUnsavedChoice = (picker: PlanetscaleCardModel, status: V2PlanetScaleIntegration): boolean =>
	picker.selectedOrg !== status.organization ||
	!sameList(parsePatternList(picker.includeBranches.value), status.scrape_target?.include_branches ?? []) ||
	!sameList(parsePatternList(picker.excludeBranches.value), status.scrape_target?.exclude_branches ?? [])

/** Branches the saved globs keep, over the inventory's branch names. */
const matchedBranches = (status: V2PlanetScaleIntegration, databases: V2PlanetScaleDatabaseList | null) => {
	if (databases === null) return null
	const names = Arr.flatMap(databases.databases, (db) => Arr.map(db.branches, (branch) => branch.name))
	const include = status.scrape_target?.include_branches ?? []
	const exclude = status.scrape_target?.exclude_branches ?? []
	return {
		kept: Arr.filter(names, (name) => !isExcluded(name, include, exclude)).length,
		total: names.length,
	}
}

/** Choose data's answer: the bound organization and how much of it Maple collects. */
export const planetscaleChoice = (
	status: V2PlanetScaleIntegration,
	databases: V2PlanetScaleDatabaseList | null,
): string => {
	const counts = inventoryCountsOf(databases)
	const matched = matchedBranches(status, databases)
	return counts === null || matched === null
		? (status.organization ?? "Organization picked")
		: `${countLabel(counts.databases, "database")}, ${countLabel(matched.kept, "branch", "branches")}`
}

export type PlanetscaleFlowInputs = Readonly<{
	model: PlanetscaleCardModel
	status: V2PlanetScaleIntegration | null
	databases: V2PlanetScaleDatabaseList | null
	isStarting: boolean
	nowMs: number
}>

export const planetscaleFlowSpec = (inputs: PlanetscaleFlowInputs): FlowSpec => {
	const { status, databases } = inputs
	const picker = flowPickerOf(inputs.model, status)
	const blocked = status !== null && isAccessBlocked(status)
	const connected =
		status === null || blocked
			? null
			: status.connected
				? (status.organization ?? "Authorized")
				: status.pending_org_selection
					? "Authorized"
					: null
	const unsaved = status !== null && hasUnsavedChoice(picker, status)
	const chosen =
		status !== null && status.connected && !blocked && !unsaved
			? planetscaleChoice(status, databases)
			: null
	const live =
		status === null || !status.connected ? "pending" : derivePlanetScaleSetup(status, inputs.nowMs).live
	return {
		stages: ["connect", "choose", "live"],
		connected,
		chosen,
		live,
		hint: {
			connect: inputs.isStarting
				? "Waiting for you to approve in PlanetScale."
				: blocked
					? "Fix the authorization to continue."
					: connected === null
						? "Authorize PlanetScale to continue."
						: "Authorized. Next, choose data.",
			choose: picker.isSelecting
				? "Saving the selection."
				: chosen !== null
					? "Saved. Next, go live."
					: picker.selectedOrg === null
						? "Pick an organization to continue."
						: "Save the selection to continue.",
			live:
				live === "healthy"
					? "Live. Maple collects branch metrics on its own."
					: "Saved. Safe to leave while collection starts.",
		},
	}
}
