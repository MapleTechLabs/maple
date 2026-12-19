import { describe, expect, it } from "vitest"
import { renderTemplate, type TemplateContext } from "./renderer"

const ctx: TemplateContext = {
	"rule.name": "Checkout errors",
	severity: "critical",
	"observed.summary": "8% > 5%",
	group: "all",
	window: "5m",
}

describe("renderTemplate", () => {
	it("never throws on a malformed template — leaves it as literal text", () => {
		const broken = "hello {{ rule.name "
		expect(() => renderTemplate(broken, ctx)).not.toThrow()
		expect(renderTemplate(broken, ctx).text).toBe("hello {{ rule.name ")
	})

	it("tolerates whitespace inside the braces", () => {
		expect(renderTemplate("{{rule.name}} {{   severity   }}", ctx).text).toBe("Checkout errors critical")
	})
})
