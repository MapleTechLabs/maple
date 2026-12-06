import { describe, expect, test } from "bun:test"
import { Array as Arr, Option, Record as Rec, Result, String as Str } from "effect"
import { type BuildRecordInput, buildRecord, parseAlchemyState, parseServiceMap } from "./deployments"

const STATE = {
	"shop/prd/api": {
		resourceType: "Cloudflare.Worker",
		fqn: "api",
		status: "updated",
		props: { env: { STRIPE_KEY: "sk_live_never_sent" } },
		attr: { workerName: "shop-api", versionId: "v2" },
		bindings: [
			{
				sid: "b",
				data: { bindings: [{ type: "plain_text", name: "MAPLE_SERVICE_NAME", text: "shop-api" }] },
			},
		],
	},
}

const input = (overrides: Partial<BuildRecordInput> = {}): BuildRecordInput => ({
	stack: "shop",
	stage: "prd",
	state: Option.some(STATE),
	services: [],
	serviceMap: new Map(),
	release: Option.none(),
	environment: Option.none(),
	outcome: "succeeded",
	idempotencyKey: Option.none(),
	env: {},
	...overrides,
})

describe("parseAlchemyState", () => {
	test("skips the log lines alchemy prints before the JSON", () => {
		const parsed = parseAlchemyState(`Loading state...\nwarn: something\n${JSON.stringify(STATE)}`)
		expect(Result.getOrThrow(parsed)).toEqual(STATE)
	})

	test("refuses text that is not JSON without echoing it", () => {
		const parsed = parseAlchemyState("password=hunter2\n{ not json")
		expect(Result.isFailure(parsed)).toBe(true)
		if (Result.isFailure(parsed)) expect(parsed.failure.message).not.toContain("hunter2")
	})
})

describe("parseServiceMap", () => {
	test("reads fqn=service pairs, keeping an = inside the service", () => {
		const map = Result.getOrThrow(parseServiceMap(["api=shop-api", "web=a=b"]))
		expect([...map]).toEqual([
			["api", "shop-api"],
			["web", "a=b"],
		])
	})

	test("refuses an entry with no fqn or no service", () => {
		expect(Result.isFailure(parseServiceMap(["=svc"]))).toBe(true)
		expect(Result.isFailure(parseServiceMap(["api="]))).toBe(true)
		expect(Result.isFailure(parseServiceMap(["api"]))).toBe(true)
	})
})

describe("buildRecord", () => {
	test("takes the release, actor and run key from GitHub Actions, per stage and outcome", () => {
		const { body } = Result.getOrThrow(
			buildRecord(
				input({
					outcome: "failed",
					env: {
						GITHUB_SERVER_URL: "https://github.com",
						GITHUB_REPOSITORY: "acme/shop",
						GITHUB_RUN_ID: "42",
						GITHUB_ACTOR: "octo",
						GITHUB_SHA: "abc123",
					},
				}),
			),
		)
		expect(body).toMatchObject({
			release: "abc123",
			actor: "octo",
			services: ["shop-api"],
			outcome: "failed",
		})
		expect(body.idempotency_key).toEndWith(":shop/prd:failed")
		expect(JSON.stringify(body)).not.toContain("sk_live_never_sent")
	})

	test("keeps the idempotency key within the server's 256 characters for long names", () => {
		const long = Str.repeat(250)("s")
		const env = { GITHUB_REPOSITORY: "acme/shop", GITHUB_RUN_ID: "42" }
		const a = Result.getOrThrow(buildRecord(input({ stack: long, stage: "prd", env }))).body
		const b = Result.getOrThrow(buildRecord(input({ stack: long, stage: "stg", env }))).body
		expect(a.idempotency_key?.length).toBeLessThanOrEqual(256)
		expect(a.idempotency_key).toEndWith(":succeeded")
		expect(a.idempotency_key).not.toBe(b.idempotency_key)

		// Two long run keys that differ only at the end stay apart.
		const runKey = (tail: string) =>
			Result.getOrThrow(
				buildRecord(input({ idempotencyKey: Option.some(`${Str.repeat(250)("r")}${tail}`) })),
			).body.idempotency_key
		expect(runKey("1")).not.toBe(runKey("2"))
	})

	test("lets flags win over CI and merges --service with declared services", () => {
		const { body } = Result.getOrThrow(
			buildRecord(
				input({
					services: ["billing", "shop-api"],
					release: Option.some("v1.2.0"),
					env: { GITHUB_SHA: "abc123" },
				}),
			),
		)
		expect(body.release).toBe("v1.2.0")
		expect(body.services).toEqual(["billing", "shop-api"])
	})

	test("falls back to the release alone when the state holds nothing readable", () => {
		const built = Result.getOrThrow(
			buildRecord(input({ state: Option.some({ junk: 1 }), services: ["billing"] })),
		)
		expect(built.body.snapshot).toBeUndefined()
		expect(built.warnings).toHaveLength(1)
	})

	test("records the release and declared services when the graph is over the size caps", () => {
		const big = Rec.fromEntries(
			Arr.makeBy(
				2001,
				(i) =>
					[
						`shop/prd/w${i}`,
						{ ...STATE["shop/prd/api"], fqn: `w${i}`, attr: { workerName: `shop-w${i}` } },
					] as const,
			),
		)
		const built = Result.getOrThrow(buildRecord(input({ state: Option.some(big) })))
		expect(built.body.snapshot).toBeUndefined()
		expect(built.body.services).toEqual(["shop-api"])
		expect(built.warnings).toHaveLength(1)
	})

	test("refuses a record with no readable state and no service", () => {
		expect(Result.isFailure(buildRecord(input({ state: Option.none() })))).toBe(true)
		expect(Result.isFailure(buildRecord(input({ state: Option.some({ junk: 1 }) })))).toBe(true)
	})
})
