import { existsSync } from "node:fs"
import { expect, it } from "vitest"
import { AGENT_GATEWAY_CARDS, AGENT_GUIDE_CATEGORIES, AGENT_GUIDES } from "./agent-tracing-guides"
import { Array as Arr, String as Str } from "effect"

const hrefs = (id: string) => AGENT_GUIDE_CATEGORIES.find((c) => c.id === id)?.cards.map((c) => c.href)

it("AGENT_GUIDE_CATEGORIES", () => {
	// lists a multi-language guide under each language, opening on that language
	expect.soft(hrefs("typescript")).toContain("/docs/agent-tracing/strands?lang=typescript")
	expect.soft(hrefs("python")).toContain("/docs/agent-tracing/strands?lang=python")
	expect.soft(hrefs("csharp")).toContain("/docs/agent-tracing/microsoft-agent-framework?lang=csharp")

	// links single-language guides without a language
	expect.soft(hrefs("typescript")).toContain("/docs/agent-tracing/mastra")
	expect.soft(hrefs("python")).not.toContain("/docs/agent-tracing/mastra")

	// lists the any-language guide only under other languages
	expect.soft(hrefs("other")).toEqual(["/docs/agent-tracing/opentelemetry"])
	expect.soft(hrefs("typescript")).not.toContain("/docs/agent-tracing/opentelemetry")

	// lists gateways once on their own, not under a language
	expect.soft(Arr.map(AGENT_GATEWAY_CARDS, (c) => c.href)).toContain("/docs/agent-tracing/openrouter")
	const languageHrefs = Arr.flatMap(AGENT_GUIDE_CATEGORIES, (c) => Arr.map(c.cards, (card) => card.href))
	expect
		.soft(Arr.some(languageHrefs, (href) => Str.startsWith("/docs/agent-tracing/openrouter")(href)))
		.toBe(false)

	// points every guide at a page
	for (const g of AGENT_GUIDES) {
		const base = new URL(`../content/docs/agent-tracing/${g.slug}`, import.meta.url).pathname
		expect.soft(existsSync(`${base}.md`) || existsSync(`${base}.mdx`), g.slug).toBe(true)
	}
})
