import * as Num from "effect/Number"
import { abs } from "@maple/math"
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
		this.screen.x = Num.divideUnsafe(Num.multiply(Num.sum(1, this.screen.x), size.width), 2)
		this.screen.y = Num.divideUnsafe(Num.multiply(Num.subtract(1, this.screen.y), size.height), 2)
		this.width = Num.ReducerMax.combine(32, Num.multiply(Num.multiply(2, this.radius), camera.zoom))
		this.height = Num.ReducerMax.combine(32, Num.multiply(Num.multiply(2, this.halfHeight), camera.zoom))
	}

	contains({ offsetX, offsetY }: Pick<ToolPointer, "offsetX" | "offsetY">) {
		return (
			abs(Num.subtract(this.screen.x, offsetX)) <= Num.divideUnsafe(this.width, 2) &&
			abs(Num.subtract(this.screen.y, offsetY)) <= Num.divideUnsafe(this.height, 2)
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
