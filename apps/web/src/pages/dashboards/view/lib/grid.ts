import { type DashboardDocument, ROOT_CONTAINER_KEY } from "@maple/domain/http"
import type { GridGeometry, Layout } from "@maple/grid-engine"
import { groupWidgetsByContainer } from "@maple/widgets/dashboard"
import type { GridTier } from "../../kit/grid-breakpoints"

// One container's grid (the root canvas, or a section tab): the tier for the one measured width
// every grid shares, the stored layout projected onto it, and the pixel geometry a gesture resolves
// cells with.

type Widget = DashboardDocument["widgets"][number]

export type CanvasGrid<W extends { readonly id: string } = Widget> = Readonly<{
	/** `containerKeyOf`: which grid this is. */
	key: string
	tier: GridTier
	widgets: ReadonlyArray<W>
	/** `projectLayout`: what is stored, before compaction; a commit diffs against this. */
	stored: Layout
	/** `normalizeLayout`: what the grid draws while nobody is interacting. */
	layout: Layout
	geometry: GridGeometry
}>

/** A container's widgets; one addressing a group or tab that no longer exists lands on the root. */
export const widgetsOfContainer = (document: DashboardDocument, key: string): ReadonlyArray<Widget> =>
	groupWidgetsByContainer(document).get(key) ?? []

export const rootWidgetsOf = (document: DashboardDocument): ReadonlyArray<Widget> =>
	widgetsOfContainer(document, ROOT_CONTAINER_KEY)
