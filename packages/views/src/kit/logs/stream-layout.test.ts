import { describe, expect, test } from "vitest"
import { pinnedColumnParts } from "./stream-layout"

describe("logs stream: pinned column labels", () => {
	const label = (key: string) => pinnedColumnParts(key).label
	const whole = (key: string) => {
		const parts = pinnedColumnParts(key)
		return `${parts.prefix}${parts.label}${parts.suffix}`
	}

	test("names the attribute by its last specific segment", () => {
		expect(label("deployment.environment.name")).toBe("environment")
		expect(label("service.name")).toBe("service")
		expect(label("k8s.pod.id")).toBe("pod")
		expect(label("cloud.region")).toBe("region")
		expect(label("name")).toBe("name")
		expect(label("http.response.status_code")).toBe("status_code")
	})

	test("the parts still spell the full key", () => {
		for (const key of ["deployment.environment.name", "cloud.region", "name", "k8s.pod.id"]) {
			expect(whole(key)).toBe(key)
		}
	})
})
