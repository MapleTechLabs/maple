import { describe, expect, it } from "vitest"
import { isPerInstanceResourceKey } from "./attribute-scopes"

describe("isPerInstanceResourceKey", () => {
	it("is true for a key the resource value rollups leave out, by name or by last segment", () => {
		expect(isPerInstanceResourceKey("k8s.pod.name")).toBe(true)
		expect(isPerInstanceResourceKey("container.name")).toBe(true)
		expect(isPerInstanceResourceKey("k8s.pod.uid")).toBe(true)
		expect(isPerInstanceResourceKey("process.pid")).toBe(true)
	})

	it("is false for a key the rollups hold values of", () => {
		expect(isPerInstanceResourceKey("service.version")).toBe(false)
		expect(isPerInstanceResourceKey("k8s.namespace.name")).toBe(false)
		expect(isPerInstanceResourceKey("cloud.region")).toBe(false)
		// A last segment matches after a dot only.
		expect(isPerInstanceResourceKey("rapid")).toBe(false)
	})
})
