import { describe, expect, test } from "vitest"
import worker from "./worker-entry"

// The ASSETS binding: the home page, its built 404 page, and nothing else.
const assets = {
	fetch: (request: Request): Promise<Response> => {
		const path = new URL(request.url).pathname
		if (path === "/")
			return Promise.resolve(new Response("home", { headers: { "content-type": "text/html" } }))
		if (path === "/404.html") return Promise.resolve(new Response("missing"))
		return Promise.resolve(new Response(null, { status: 404 }))
	},
}

const serve = (path: string) => worker.fetch(new Request(`https://safesight.dev${path}`), { ASSETS: assets })

describe("safesight landing worker", () => {
	test("a page keeps its body and gains the security headers", async () => {
		const response = await serve("/")
		expect(response.status).toBe(200)
		expect(await response.text()).toBe("home")
		expect(response.headers.get("x-frame-options")).toBe("DENY")
		expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
	})

	test("an unknown path answers 404 with the built 404 page, headers included", async () => {
		const response = await serve("/nope")
		expect(response.status).toBe(404)
		expect(await response.text()).toBe("missing")
		expect(response.headers.get("x-content-type-options")).toBe("nosniff")
	})
})
