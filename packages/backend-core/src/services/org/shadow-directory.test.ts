import { expect, it, vi } from "vitest"
import { Effect, Option, Redacted } from "effect"
import { shadowDirectory } from "./shadow-directory"

const pages = vi.hoisted(() => {
	const calls: string[] = []
	globalThis.fetch = async (input, init) => {
		const request = input instanceof Request ? input : new Request(String(input), init)
		const url = new URL(request.url)
		const offset = url.searchParams.get("offset") ?? "0"
		calls.push(`${url.pathname}:${offset}:${url.searchParams.get("limit")}`)
		const row = (id: string, optIn: boolean, region: string) => ({
			object: "organization",
			id,
			name: id,
			slug: id,
			public_metadata: { smartalertsshadow: optIn, regions: [region] },
			private_metadata: {},
			created_at: 0,
			updated_at: 0,
		})
		const data =
			offset === "0"
				? [row("org_disabled", false, "us"), row("org_eu", true, "eu")]
				: offset === "2"
					? [row("org_enabled", true, "us")]
					: []
		return Response.json({ object: "list", data, total_count: 3 })
	}
	return calls
})

it("advances past a fully filtered Clerk page using the unfiltered offset", async () => {
	const directory = shadowDirectory({
		MAPLE_ENVIRONMENT: "production",
		MAPLE_REGION: "us",
		MAPLE_AUTH_MODE: "clerk",
		CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_shadow")),
	})
	if (!directory) throw new Error("expected managed discovery")
	const first = await Effect.runPromise(directory.page(0))
	expect(first).toEqual({ orgs: [], next: 2 })
	const last = await Effect.runPromise(directory.page(first.next ?? 0))
	expect(last).toEqual({ orgs: ["org_enabled"], next: null })
	expect(await Effect.runPromise(directory.page(3))).toEqual({ orgs: [], next: null })
	expect(pages).toEqual(["/v1/organizations:0:100", "/v1/organizations:2:100", "/v1/organizations:3:100"])
})
