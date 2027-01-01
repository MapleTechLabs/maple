import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Array as Arr, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { exitCodeOf, run } from "./program"

/** A ClickHouse that answers every statement with one status and body. */
const answering = (status: number, body: string) =>
	Layer.succeed(HttpClient.HttpClient)(
		HttpClient.make((request) =>
			Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status }))),
		),
	)

/** A ClickHouse whose request is interrupted, as Ctrl+C does mid-run. */
const interrupted = Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.interrupt))

/** The exit code the process would end with, and what it wrote to stderr. */
const exitOf = async (argv: ReadonlyArray<string>, client = answering(200, "")) => {
	const writes: Array<string> = []
	vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
		writes.push(String(chunk))
		return true
	})
	vi.spyOn(process.stdout, "write").mockImplementation(() => true)
	const exit = await Effect.runPromiseExit(run(argv).pipe(Effect.provide(client)))
	return { code: exitCodeOf(exit), stderr: Arr.join(writes, "") }
}

describe("maple-ch exit codes", () => {
	beforeEach(() => {
		vi.stubEnv("MAPLE_CH_URL", "")
	})
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it("exits 0 for help", async () => {
		expect((await exitOf(["help"])).code).toBe(0)
	})

	it("exits 2 when no URL is given", async () => {
		const result = await exitOf(["status"])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain("--url (or MAPLE_CH_URL) is required")
	})

	it("exits 2 for an unknown command", async () => {
		const result = await exitOf(["migrate", "--url=http://ch:8123"])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain("unknown command: migrate")
	})

	it("prints help and applies nothing when a command is asked for help", async () => {
		const refused = answering(500, "no statement expected")
		expect((await exitOf(["apply", "--url=http://ch:8123", "--help"], refused)).code).toBe(0)
		expect((await exitOf(["apply", "-h"], refused)).code).toBe(0)
	})

	it("reads -h as a value right after a flag that takes one, not as a call for help", async () => {
		const result = await exitOf(
			["apply", "--url=http://ch:8123", "--password", "-h"],
			answering(401, "Code: 516. Authentication failed"),
		)
		expect(result.code).toBe(3)
	})

	it("exits 2 for a flag it does not know, before it connects", async () => {
		const result = await exitOf(["apply", "--url=http://ch:8123", "--dry-run"])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain("unknown flag: --dry-run")
	})

	it("exits 2 for a flag without its value, without printing what follows it", async () => {
		const result = await exitOf(["status", "--url=http://ch:8123", "--password", "--hunter2"])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain("--password needs a value")
		expect(result.stderr).not.toContain("hunter2")
	})

	it("exits 2 for an argument that is no flag, rather than connect to the default", async () => {
		const single = await exitOf(["apply", "-password=hunter2"])
		expect(single.code).toBe(2)
		expect(single.stderr).toContain("unexpected argument: -password")
		expect(single.stderr).not.toContain("hunter2")
		expect((await exitOf(["apply", "--url=http://ch:8123", "prod"])).code).toBe(2)
	})

	it("exits 3 when ClickHouse refuses the credentials", async () => {
		const result = await exitOf(
			["status", "--url=http://ch:8123"],
			answering(401, "Code: 516. Authentication failed"),
		)
		expect(result.code).toBe(3)
		expect(result.stderr).toContain(
			"ClickHouse rejected: ClickHouse 401: Code: 516. Authentication failed",
		)
	})

	it("exits 3 when ClickHouse answers with a redirect", async () => {
		const result = await exitOf(["status", "--url=http://ch:8123"], answering(302, ""))
		expect(result.code).toBe(3)
		expect(result.stderr).toContain("ClickHouse redirect responses are not allowed (302)")
	})

	it("exits 4 when ClickHouse fails upstream", async () => {
		const result = await exitOf(["apply", "--url=http://ch:8123"], answering(503, "Service Unavailable"))
		expect(result.code).toBe(4)
	})

	it("exits 130 on an interrupt instead of reporting it as unexpected", async () => {
		const result = await exitOf(["apply", "--url=http://ch:8123"], interrupted)
		expect(result.code).toBe(130)
		expect(result.stderr).not.toContain("unexpected")
	})
})

describe("maple-ch flags", () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it("reads space-separated flag values, not just --name=value", async () => {
		vi.stubEnv("MAPLE_CH_URL", "")
		const seen: Array<{ url: string; key: string | undefined; user: string | undefined }> = []
		const recording = Layer.succeed(HttpClient.HttpClient)(
			HttpClient.make((request) => {
				seen.push({
					url: request.url,
					key: request.headers["x-clickhouse-key"],
					user: request.headers["x-clickhouse-user"],
				})
				return Effect.succeed(
					HttpClientResponse.fromWeb(request, new Response("refused", { status: 401 })),
				)
			}),
		)
		const result = await exitOf(
			["status", "--url", "http://ch:8123", "--password", "s3cret", "--user", "maple"],
			recording,
		)
		expect(result.code).toBe(3)
		expect(seen[0]).toEqual({ url: "http://ch:8123/?database=default", key: "s3cret", user: "maple" })
	})
})
