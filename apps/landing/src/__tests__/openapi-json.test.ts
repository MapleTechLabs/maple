import { expect, it } from "vitest"
import { GET, openApiDocument } from "../pages/openapi.json"
import { Array as Arr, Record as Rec } from "effect"

// Endpoint tests only need `site`; the rest of APIContext is unused.
const context = { site: new URL("https://maple.dev") } as Parameters<typeof GET>[0]

it("/openapi.json", async () => {
	{
		// serves a JSON OpenAPI 3.1 document that targets the API origin
		const response = await GET(context)
		expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8")
		const doc = await response.json()
		expect(doc.openapi).toMatch(/^3\.1\./)
		expect(doc.info.title).toBe("Maple API")
		expect(doc.servers).toEqual([
			{ url: "https://api.maple.dev", description: "Production" },
			{ url: "https://api.eu.maple.dev", description: "Production, EU region" },
		])
	}
	{
		// is function-calling ready: every operation has an operationId and a description
		const doc = openApiDocument()
		const operations = Arr.flatMap(Rec.values(doc.paths), (item) =>
			Rec.values(item as Record<string, { operationId?: string; description?: string }>),
		)
		expect.soft(operations.length).toBeGreaterThan(50)
		const ids = Arr.map(operations, (operation) => operation.operationId)
		expect.soft(new Set(ids).size).toBe(ids.length)
		for (const operation of operations) {
			expect.soft(operation.operationId).toEqual(expect.any(String))
			expect.soft(operation.description).toEqual(expect.any(String))
		}
	}
})
