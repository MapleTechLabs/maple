import { expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import type { ClickHouseDataSourceConfig } from "@maple/domain/data-sources"
import { validateClickHouseConnection } from "./connection"

const input = (url: string, extra: { user?: string; database?: string } = {}) => ({
	_tag: "clickhouse" as const,
	url,
	user: extra.user ?? "",
	database: extra.database ?? "",
})
const stored: ClickHouseDataSourceConfig = {
	_tag: "clickhouse",
	url: "https://ch.example.com:8443/",
	user: "maple",
	database: "shop",
}

const failure = (effect: ReturnType<typeof validateClickHouseConnection>) =>
	Effect.runSync(Effect.exit(effect)).pipe((exit) =>
		Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "succeeded",
	)

it("validateClickHouseConnection", () => {
	{
		// trims, defaults user and database, and stores an empty password on create
		const result = Effect.runSync(
			validateClickHouseConnection(input("  https://ch.example.com:8443  "), null),
		)
		expect.soft(result).toEqual({
			config: {
				_tag: "clickhouse",
				url: "https://ch.example.com:8443/",
				user: "default",
				database: "default",
			},
			secret: "",
		})
	}

	// reports invalid endpoints on the URL field
	for (const url of [
		"http://localhost:8123",
		"http://127.0.0.1:8123",
		"http://10.0.0.5:8123",
		"http://169.254.169.254/",
		"http://[::1]:8123",
		"ftp://ch.example.com",
		"ch.example.com:8123",
		"https://user:pw@ch.example.com",
		"https://ch.example.com/?user=x",
	]) {
		const message = failure(validateClickHouseConnection(input(url), null))
		expect.soft(message, String(url)).toContain('"field":"url"')
	}

	// refuses a user name with ':' since it would split Basic auth
	expect
		.soft(failure(validateClickHouseConnection(input("https://ch.example.com", { user: "a:b" }), null)))
		.toContain('"field":"user"')

	{
		// keeps the stored password on update within the same origin
		const result = Effect.runSync(
			validateClickHouseConnection(
				input("https://ch.example.com:8443/proxy", { user: "other", database: "x" }),
				stored,
			),
		)
		expect.soft(result.secret).toBeNull()
		expect.soft(result.config.user).toBe("other")
	}
	{
		// asks for the password again when the host changes, and takes a new one when sent
		expect
			.soft(failure(validateClickHouseConnection(input("https://evil.example.com"), stored)))
			.toContain('"field":"password"')
		const result = Effect.runSync(
			validateClickHouseConnection({ ...input("https://evil.example.com"), password: "pw" }, stored),
		)
		expect.soft(result.secret).toBe("pw")
	}
	{
		// rejects plaintext http when a non-empty password is provided, while allowing passwordless http
		const message = failure(
			validateClickHouseConnection({ ...input("http://ch.example.com:8123"), password: "pw" }, null),
		)
		expect.soft(message).toContain('"field":"url"')
		expect.soft(message).toContain("HTTPS")

		const passwordless = Effect.runSync(
			validateClickHouseConnection({ ...input("http://ch.example.com:8123"), password: "" }, null),
		)
		expect.soft(passwordless.secret).toBe("")
		expect.soft(passwordless.config.url).toBe("http://ch.example.com:8123/")
	}
})
