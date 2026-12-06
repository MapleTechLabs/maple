import { describe, expect, test } from "bun:test"
import { Option, Result, String as Str } from "effect"
import { type BuildRecordInput, buildRecord } from "./deployments"

const input = (overrides: Partial<BuildRecordInput> = {}): BuildRecordInput => ({
	stack: "shop",
	stage: "prd",
	services: ["shop-api"],
	release: Option.none(),
	environment: Option.none(),
	outcome: "succeeded",
	idempotencyKey: Option.none(),
	env: {},
	...overrides,
})

describe("buildRecord", () => {
	test("takes the release, actor and run key from GitHub Actions, per stage and outcome", () => {
		const body = Result.getOrThrow(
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
		expect(body.snapshot).toBeUndefined()
		expect(body.idempotency_key).toEndWith(":shop/prd:failed")
	})

	test("keeps the idempotency key within the server's 256 characters for long names", () => {
		const long = Str.repeat(250)("s")
		const env = { GITHUB_REPOSITORY: "acme/shop", GITHUB_RUN_ID: "42" }
		const a = Result.getOrThrow(buildRecord(input({ stack: long, stage: "prd", env })))
		const b = Result.getOrThrow(buildRecord(input({ stack: long, stage: "stg", env })))
		expect(a.idempotency_key?.length).toBeLessThanOrEqual(256)
		expect(a.idempotency_key).toEndWith(":succeeded")
		expect(a.idempotency_key).not.toBe(b.idempotency_key)

		// Two long run keys that differ only at the end stay apart.
		const runKey = (tail: string) =>
			Result.getOrThrow(
				buildRecord(input({ idempotencyKey: Option.some(`${Str.repeat(250)("r")}${tail}`) })),
			).idempotency_key
		expect(runKey("1")).not.toBe(runKey("2"))
	})

	test("lets flags win over CI", () => {
		const body = Result.getOrThrow(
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

	test("refuses a record that names no service", () => {
		expect(Result.isFailure(buildRecord(input({ services: [] })))).toBe(true)
	})
})
