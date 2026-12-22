import { expect, it, vi } from "vitest"
import { Array as Arr, Effect, Option, Redacted, String as Str } from "effect"
import { OrgId } from "@maple/domain/http"
import { shadowDirectory } from "./shadow-directory"

const pages = vi.hoisted(() => {
	const calls: string[] = []
	globalThis.fetch = async (input, init) => {
		const request = input instanceof Request ? input : new Request(String(input), init)
		const url = new URL(request.url)
		const offset = url.searchParams.get("offset") ?? "0"
		const row = (id: string, region: string) => ({
			object: "organization",
			id,
			name: id,
			slug: id,
			public_metadata: { regions: [region] },
			private_metadata: {},
			created_at: 0,
			updated_at: 0,
		})
		if (Str.startsWith("/v1/organizations/")(url.pathname))
			return Response.json(row(Str.slice("/v1/organizations/".length)(url.pathname), "us"))
		calls.push(`${url.pathname}:${offset}:${url.searchParams.get("limit")}`)
		const data =
			offset === "0"
				? [row("org_eu_1", "eu"), row("org_eu_2", "eu")]
				: offset === "2"
					? [row("org_us", "us"), row("org_us_trial", "us")]
					: []
		return Response.json({ object: "list", data, total_count: 4 })
	}
	return calls
})

const directoryFor = (...paying: ReadonlyArray<string>) =>
	shadowDirectory(
		{
			MAPLE_ENVIRONMENT: "production",
			MAPLE_REGION: "us",
			MAPLE_AUTH_MODE: "clerk",
			CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_shadow")),
		},
		{ list: Effect.succeed(new Set(Arr.map(paying, (id) => OrgId.make(id)))) },
	)

it("advances past a fully filtered Clerk page using the unfiltered offset", async () => {
	const directory = directoryFor("org_eu_1", "org_us")
	if (!directory) throw new Error("expected managed discovery")
	const first = await Effect.runPromise(directory.page(0))
	expect(first).toEqual({ orgs: [], next: 2 })
	const last = await Effect.runPromise(directory.page(first.next ?? 0))
	expect(last).toEqual({ orgs: ["org_us"], next: null })
	expect(await Effect.runPromise(directory.page(4))).toEqual({ orgs: [], next: null })
	expect(pages).toEqual(["/v1/organizations:0:100", "/v1/organizations:2:100", "/v1/organizations:4:100"])
})

it("refuses a read for an org without a paid plan before asking Clerk", async () => {
	const directory = directoryFor("org_us")
	if (!directory) throw new Error("expected managed discovery")
	expect(await Effect.runPromise(directory.allowed("org_us"))).toBe(true)
	expect(await Effect.runPromise(directory.allowed("org_us_trial"))).toBe(false)
})
