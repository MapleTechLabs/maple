// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One container's grid (the root canvas, or a group tab): the tier for the one measured width
 * every grid shares, the stored layout projected onto it, and the pixel geometry a gesture resolves
 * cells with. As `page/dashboards/view/grid`, over the document and width instead of the Model.
 */
import { type DashboardDocument, ROOT_CONTAINER_KEY } from "@maple/domain/http"
import { normalizeLayout } from "@maple/grid-engine"
import {
	GRID_ROW_HEIGHT,
	projectLayout,
	tierForWidth,
} from "../../../../page/dashboards/kit/grid-breakpoints"
import { type CanvasGrid, widgetsOfContainer } from "../../../../page/dashboards/view/grid"

export { type CanvasGrid, rootWidgetsOf, widgetsOfContainer } from "../../../../page/dashboards/view/grid"

export const canvasGridFor = (
	document: DashboardDocument,
	gridWidth: number,
	key: string = ROOT_CONTAINER_KEY,
): CanvasGrid | null => {
	if (gridWidth <= 0) return null
	const tier = tierForWidth(gridWidth)
	const widgets = widgetsOfContainer(document, key)
	const stored = projectLayout(widgets, tier)
	return {
		key,
		tier,
		widgets,
		stored,
		layout: normalizeLayout(stored, tier.cols, tier.canonical ? "vertical" : "none"),
		geometry: {
			width: gridWidth,
			cols: tier.cols,
			rowHeight: GRID_ROW_HEIGHT,
			gap: tier.margin,
			padding: [0, tier.margin[1]],
		},
	}
}
