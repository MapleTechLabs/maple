import { describe, expect, it } from "vitest"
import { iconSvg } from "./icon-svg"
import { Array as Arr, String as Str } from "effect"

const rootAttributes = (svg: string): Map<string, string> => {
	const root = Str.slice(0, svg.indexOf(">"))(svg)
	return new Map(
		Arr.map([...root.matchAll(/ ([\w:-]+)="([^"]*)"/g)], (match) => [match[1] ?? "", match[2] ?? ""]),
	)
}

describe("iconSvg", () => {
	it("replaces a default attribute once and escapes attribute values", () => {
		const svg = iconSvg("MapleMark", {
			attributes: { "aria-hidden": "true", "aria-label": `a & "b" <c` },
		})
		const root = rootAttributes(svg)
		expect(root.get("role")).toBe("img")
		expect(root.get("aria-hidden")).toBe("true")
		expect(root.get("aria-label")).toBe("a &amp; &quot;b&quot; &lt;c")
		expect(Str.split("aria-label=")(svg).length).toBe(2)
	})
})
