import type { Attributes } from "@opentelemetry/api"
import { expect, it } from "vitest"
import { addAttribute, cleanAttributes } from "./attributes"

it("attribute values", () => {
	{
		// keeps a plain object whose own key is named constructor
		const value = { constructor: "Widget", count: 1 }
		const { attributes, dropped } = cleanAttributes({ widget: value })
		expect.soft(dropped).toBe(0)
		expect.soft(attributes["widget"]).toEqual({ constructor: "Widget", count: 1 })
	}
	{
		// drops a class instance and keeps a null-prototype object
		const bare: Record<string, number> = Object.create(null)
		bare["n"] = 1
		const { attributes, dropped } = cleanAttributes({ date: new Date(0), bare })
		expect.soft(dropped).toBe(1)
		expect.soft(Object.keys(attributes)).toEqual(["bare"])
	}
})

it("an attribute key named __proto__", () => {
	// is stored as an own attribute, not through the prototype setter
	const target: Attributes = {}
	expect.soft(addAttribute(target, 0, "__proto__", "value")).toBe("added")
	expect.soft(Object.keys(target)).toEqual(["__proto__"])
	expect.soft(Object.getPrototypeOf(target)).toBe(Object.prototype)

	// survives cleaning input parsed from JSON
	const parsed: Attributes = JSON.parse('{"__proto__":"value","other":1}')
	const { attributes } = cleanAttributes(parsed)
	expect.soft(Object.entries(attributes)).toEqual([
		["__proto__", "value"],
		["other", 1],
	])
})
