import type { Rect } from "../xyflow/geometry"

// The service map minimap's node rects.

export interface MiniMapNode extends Rect {
	readonly fill: string
}
