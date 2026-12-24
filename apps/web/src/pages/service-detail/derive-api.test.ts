import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { leadingCodes } from "./derive-api"

const leading = (codes: ReadonlyArray<string>) => leadingCodes(codes, (code) => code)

describe("the status codes a service's API tab lists", () => {
	test("the busiest 5xx takes the last place when four 4xx are busier", () => {
		expect(leading(["402", "401", "404", "429", "413", "503", "500"])).toEqual([
			"402",
			"401",
			"404",
			"503",
		])
	})

	test("the busiest four stand when a 5xx is among them, or none was answered", () => {
		expect(leading(["402", "500", "404", "429", "503"])).toEqual(["402", "500", "404", "429"])
		expect(leading(["402", "401", "404", "429", "413"])).toEqual(["402", "401", "404", "429"])
		expect(leading(Arr.make("500"))).toEqual(["500"])
	})
})
