import { expect, it } from "vitest"
import { isPerInstanceResourceKey } from "./attribute-scopes"

it("isPerInstanceResourceKey", () => {
	// is true for a key the resource value rollups leave out, by name or by last segment
	expect.soft(isPerInstanceResourceKey("k8s.pod.name")).toBe(true)
	expect.soft(isPerInstanceResourceKey("container.name")).toBe(true)
	expect.soft(isPerInstanceResourceKey("k8s.pod.uid")).toBe(true)
	expect.soft(isPerInstanceResourceKey("process.pid")).toBe(true)

	// is false for a key the rollups hold values of
	expect.soft(isPerInstanceResourceKey("service.version")).toBe(false)
	expect.soft(isPerInstanceResourceKey("k8s.namespace.name")).toBe(false)
	expect.soft(isPerInstanceResourceKey("cloud.region")).toBe(false)
	// A last segment matches after a dot only.
	expect.soft(isPerInstanceResourceKey("rapid")).toBe(false)
})
