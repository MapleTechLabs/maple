// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the side sheet shows: kept as the last incident or Add while it animates out. */
import { Array as Arr, Option } from "effect"
import type { EditorModel } from "./model"
import { type Ctx, incidentsOf } from "./reads"

/** The open incident as listed, else the one the sheet last showed. */
const shownIncident = (c: Ctx): EditorModel["sheetIncident"] => {
	const panel = c.model.panel
	if (panel?._tag !== "Incident") return c.model.sheetIncident
	return Option.getOrElse(
		Arr.findFirst(incidentsOf(c), (row) => row.id === panel.incidentId),
		() => c.model.sheetIncident,
	)
}

/**
 * The sheet is open while an incident or Add is; it keeps showing the last of them, the incident
 * as last listed, while it animates out.
 */
export const withSheet = (c: Ctx): EditorModel => {
	const panel = c.model.panel
	const isWanted = panel !== null && panel._tag !== "Component"
	return {
		...c.model,
		sheetPanel: isWanted ? panel : c.model.sheetPanel,
		sheetIncident: shownIncident(c),
	}
}

