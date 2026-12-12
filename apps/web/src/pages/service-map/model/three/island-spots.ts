import * as THREE from "three"
import type { Size } from "./camera"
import type { Vec3 } from "./kit"
import type { ToolPointer } from "./tools"

/** World-space anchors share one projection for touch, mouse and keyboard.
 * Hit areas have a minimum size even when the island is zoomed out. */
export class IslandSpot extends THREE.Group {
	readonly screen = new THREE.Vector3()
	width = 0
	height = 0
	constructor(
		readonly landmark: "seaplane" | "lighthouse" | "sailboat" | "campfire",
		center: Vec3,
		readonly radius: number,
		readonly halfHeight: number,
		readonly trigger: (reducedMotion: boolean) => number,
	) {
		super()
		this.position.set(...center)
	}

	project(camera: THREE.OrthographicCamera, size: Size) {
		this.getWorldPosition(this.screen).project(camera)
		this.screen.x = ((1 + this.screen.x) * size.width) / 2
		this.screen.y = ((1 - this.screen.y) * size.height) / 2
		this.width = Math.max(32, 2 * this.radius * camera.zoom)
		this.height = Math.max(32, 2 * this.halfHeight * camera.zoom)
	}

	contains({ offsetX, offsetY }: Pick<ToolPointer, "offsetX" | "offsetY">) {
		return (
			Math.abs(this.screen.x - offsetX) <= this.width / 2 &&
			Math.abs(this.screen.y - offsetY) <= this.height / 2
		)
	}
}

export function spotsOf(root: THREE.Object3D) {
	const spots: IslandSpot[] = []
	root.traverse((node) => {
		if (node instanceof IslandSpot) spots.push(node)
	})
	return spots
}
