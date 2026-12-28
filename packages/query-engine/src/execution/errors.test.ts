import { describe, expect, it } from "vitest"
import {
	WarehouseAuthError,
	WarehouseClientError,
	WarehouseConfigError,
	WarehouseInvalidSqlError,
	WarehouseQueryError,
	WarehouseQuotaExceededError,
	WarehouseSchemaDriftError,
	WarehouseUpstreamError,
} from "@maple/domain/http/warehouse-errors"
import { cleanErrorMessage, mapWarehouseError, toWarehouseQueryError } from "./errors"
import { WarehouseDriverError } from "./driver-error"

// Promise-land inputs, lifted the way a Promise-based adapter lifts them.
const classify = (pipe: string, error: unknown, authoredBy?: "maple" | "caller") =>
	mapWarehouseError(pipe, WarehouseDriverError.fromUnknown(error), authoredBy)

describe("mapWarehouseError", () => {
	it("quota", () => {
		{
			// maps the execution-time code to a quota error
			const mapped = classify("testPipe", { message: "took too long", code: "159" })
			expect(mapped).toBeInstanceOf(WarehouseQuotaExceededError)
			expect(mapped).toMatchObject({ setting: "max_execution_time", pipeName: "testPipe" })
		}
		{
			// maps the memory code to a quota error
			const mapped = classify("testPipe", { message: "out of memory", code: "241" })
			expect(mapped).toBeInstanceOf(WarehouseQuotaExceededError)
			expect(mapped).toMatchObject({ setting: "max_memory_usage" })
		}
	})

	describe("malformed SQL", () => {
		// Captured verbatim from the outage that motivated the SQL catalog sweep:
		// `if(sum(Float64Col) > 0, …, sum(UInt64Col))` on the annual
		// service-overview route, which 502'd every main chart.
		const noCommonType =
			"There is no supertype for types UInt64, Float64  because some of them are integers and some are floating point, but there is no floating point type, that can exactly represent all required integers: While processing if(sum(bEstimatedSpanCount) > 0, sum(bEstimatedSpanCount), sum(bCount)) AS count. (NO_COMMON_TYPE)"

		// The raw_sql widget and the `run_sql` MCP tool run caller-authored SQL
		// through this same classifier. Claiming their typos as Maple bugs would
		// hide the database's explanation behind "we have been alerted" and page
		// on-call for someone else's mistake.
		describe("written by the caller", () => {
			it("keeps the database's own message so the author can act on it", () => {
				{
					const mapped = classify(
						"rawSqlQuery",
						{
							message: "Illegal type String of argument of function plus",
							type: "ILLEGAL_TYPE_OF_ARGUMENT",
						},
						"caller",
					)
					expect(mapped).toBeInstanceOf(WarehouseInvalidSqlError)
					expect(mapped.message).toContain("Illegal type String of argument")
				}

				// A plain typo used to fall past every authorship-guarded rule into the
				// generic 502 "Database query failed. Contact support", which hid the one
				// thing the author needed: ClickHouse's own explanation.
				{
					// surfaces a caller's syntax error as invalid SQL rather than a 502
					const mapped = classify(
						"rawSqlQuery",
						{ message: "Syntax error near FROM", type: "SYNTAX_ERROR" },
						"caller",
					)
					expect(mapped).toBeInstanceOf(WarehouseInvalidSqlError)
					expect(mapped).not.toBeInstanceOf(WarehouseQueryError)
				}

				// Production: `EventsName != ''` on an Array column, written by the chat agent.
				{
					// reports a literal the column cannot read as invalid SQL
					const mapped = classify(
						"rawSqlQuery",
						{
							message:
								"Array does not start with '[' character: while converting '' to Array(String) (CANNOT_READ_ARRAY_FROM_TEXT)",
						},
						"caller",
					)
					expect(mapped).toBeInstanceOf(WarehouseInvalidSqlError)
				}

				// The stale `FROM web_events` left in a saved raw_sql widget by the
				// product_events rename: the author's to fix, not a Maple 5xx.
				{
					// reports a table dropped out from under a saved widget to the author
					const mapped = classify(
						"rawSqlQuery",
						{
							message: "Unknown table expression identifier 'web_events' in scope SELECT",
							type: "UNKNOWN_TABLE",
						},
						"caller",
					)
					expect(mapped).toBeInstanceOf(WarehouseInvalidSqlError)
					expect(mapped.message).toContain("web_events")
				}

				// Agent SQL from prod, as Tinybird returns it: the exception type only in the text.
				// classifies rejected agent SQL as invalid
				for (const message of [
					"[Error] Unknown expression identifier `Status` in scope SELECT * FROM traces FORMAT JSON. (UNKNOWN_IDENTIFIER)",
					"[Error] Function with name `toStartOfTenSeconds` does not exist. In scope SELECT 1. (UNKNOWN_FUNCTION)",
					"[Error] Illegal type DateTime64(9) of argument of function intDiv. (ILLEGAL_TYPE_OF_ARGUMENT)",
					"[Error] Column `SpanName` is not under aggregate function and not in GROUP BY keys. (NOT_AN_AGGREGATE)",
					"[Error] Cannot parse string '2026-10-04T00:00:00Z' as DateTime64(9). (CANNOT_PARSE_DATETIME)",
					"[Error] Table expression modifiers FINAL are not supported for subquery SELECT * FROM (SELECT * FROM session_replays) AS session_replays. (UNSUPPORTED_METHOD)",
				]) {
					expect(classify("rawSqlQuery", { message }, "caller"), String(message)).toBeInstanceOf(
						WarehouseInvalidSqlError,
					)
				}
			})

			// Run_sql failures from prod (2026-11-01/02), as Tinybird returns them: the type
			// followed by `(version ...)` or `(query_id=...)`, or no type in the text at all.
			const tinybirdSuffixed = [
				"[Error] You cannot use the aggregate function 'any(LogAttributes) AS LogAttributes is found in GROUP BY in query. (ILLEGAL_AGGREGATION) (version 25.8.40.3 (official build))\\n'' or its alias inside another aggregate function. (query_id=01M6F82AEM8S814XAYWXPNP6EB)",
				"[Error] Cannot load time zone %Asia/Tokyo: In scope SELECT min(formatDateTime(toDateTime(Timestamp, '%Asia/Tokyo'), '%H:%i')) AS f FROM logs WHERE $__orgFilter LIMIT 20. (BAD_ARGUMENTS) (query_id=01M6DDV3RJZY99C4238Z06TZ3J)",
				"[Error] Cannot determine join keys in JOIN ON expression [Predcates: () Residual filter: ((less(abs(dateDiff('millisecond'_String, __table5.Timestamp, __table2.Timestamp)), 1500_UInt16)))]. (INVALID_JOIN_ON_EXPRESSION) (query_id=01M6C4Q99ZD7YNSK69C0AXQFT7)",
				"[Error] You cannot use the aggregate function 'median(n)' or its alias inside another aggregate function. (query_id=01M6DRGTQTDNMDG6T67C3CA3KQ)",
				"[Error] Neither IPv4 nor IPv6 address: '' (query_id=01M6F9GZN546YBS057R6GEXWC3)",
				// 2026-11-25/27: a non-constant `NOT IN` list, and a rollup state read without -Merge.
				"HTTP 400: [Error] Function 'notIn' is supported only if second argument is constant or table expression. (UNSUPPORTED_METHOD) (query_id=01M8AE3E8NDKENWEFM3XEV7N4P)",
				"[Error] Some columns need to be aggregated by using the -Merge suffix. Use 'with Merge suffix. because it corresponds to different aggregate function: quantilesTDigest instead of quantilesMerge'. (query_id=01M8DSF4YTVWDJ9MBVNSTVZW5S)",
			]

			it("classifies caller errors from Tinybird as invalid SQL", () => {
				for (const message of tinybirdSuffixed) {
					expect
						.soft(classify("rawSqlQuery", { message, status: 400 }, "caller"), String(message))
						.toBeInstanceOf(WarehouseInvalidSqlError)
				}

				// distinguishes internal SQL failures from caller errors
				for (const message of tinybirdSuffixed) {
					expect
						.soft(classify("p", { message, status: 400 }, "maple"), String(message))
						.not.toBeInstanceOf(WarehouseInvalidSqlError)
				}

				// defaults to caller authorship, the conservative reading
				expect(classify("p", { message: noCommonType })).toBeInstanceOf(WarehouseInvalidSqlError)
			})
		})

		// Schema drift is the customer's cluster missing a column, and its remediation
		// is "run schema apply". Only a query MAPLE generated can testify to that: an
		// unknown identifier in caller-authored SQL is a typo in that query.
		//
		// This previously classified as drift for BOTH authors, so `run_sql` agents
		// hitting `Missing columns: t.OrgId` — their own bad alias — told the customer
		// their cluster was out of sync.
		it("classifies an unknown identifier as drift only for Maple-authored SQL", () => {
			expect
				.soft(classify("p", { message: "Missing columns", type: "UNKNOWN_IDENTIFIER" }, "maple"))
				.toBeInstanceOf(WarehouseSchemaDriftError)

			// classifies an unknown identifier in caller-authored SQL as invalid SQL, not drift
			const mapped = classify(
				"p",
				{ message: "Missing columns: t.OrgId", type: "UNKNOWN_IDENTIFIER" },
				"caller",
			)
			expect(mapped).toBeInstanceOf(WarehouseInvalidSqlError)
			expect(mapped).not.toBeInstanceOf(WarehouseSchemaDriftError)

			// `mapWarehouseError` defaults to "caller" — the conservative reading — so an
			// unannotated call site must not produce a customer-blaming drift error.
			// does not claim drift when authorship is unstated
			expect
				.soft(classify("p", { message: "Missing columns", type: "UNKNOWN_IDENTIFIER" }))
				.not.toBeInstanceOf(WarehouseSchemaDriftError)
		})
	})

	describe("caller SQL the database refused", () => {
		// Shapes from production run_sql spans: each went out as a server error issue.
		it("recognizes SQL errors by type", () => {
			for (const [type, message] of [
				[
					"NOT_IMPLEMENTED",
					"[Error] Correlated subqueries in aggregate function argument are not supported.",
				],
				["CANNOT_COMPILE_REGEXP", "[Error] OptimizedRegularExpression: cannot compile re2: {0,2500}"],
				["SIZES_OF_ARRAYS_DONT_MATCH", "[Error] Arrays passed to arrayMap must have equal size."],
				["UNSUPPORTED_METHOD", "[Error] Qualified matcher turns.* found a non-compound expression"],
				["CANNOT_PARSE_NUMBER", "[Error] Cannot parse Float64 from String"],
				[
					"MULTIPLE_EXPRESSIONS_FOR_ALIAS",
					"[Error] Duplicate aliases t for table expressions in FROM section are not allowed. Try to register traces. Already registered Timestamp AS t.",
				],
			] as const) {
				expect
					.soft(classify("rawSqlQuery", { message, type, status: 400 }, "caller"), String(type))
					.toBeInstanceOf(WarehouseInvalidSqlError)
			}

			// reads an unknown column as invalid SQL even when the echoed SQL looks like a network failure
			const message =
				"[Error] Unknown expression or function identifier `DeploymentEnv` in scope SELECT count() FROM traces WHERE StatusMessage LIKE '%fetch failed%'"
			expect(classify("rawSqlQuery", { message, type: "UNKNOWN_IDENTIFIER" }, "caller")).toBeInstanceOf(
				WarehouseInvalidSqlError,
			)
		})

		it("reads a 400 with a bare exception code as invalid SQL", () => {
			const mapped = classify(
				"rawSqlQuery",
				{
					message:
						"HTTP 400: [Error] Some columns need to be aggregated by using the -Merge suffix.",
					code: "43",
					status: 400,
				},
				"caller",
			)
			expect(mapped).toBeInstanceOf(WarehouseInvalidSqlError)
		})

		it("reads a table Maple never had as invalid SQL, and a missing Maple table as configuration", () => {
			expect
				.soft(
					classify(
						"rawSqlQuery",
						{ message: "HTTP 403: Resource 'traces_hourly' not found", status: 403 },
						"caller",
					),
				)
				.toBeInstanceOf(WarehouseInvalidSqlError)
			expect
				.soft(
					classify(
						"rawSqlQuery",
						{ message: "HTTP 403: Resource 'profiles' not found", status: 403 },
						"caller",
					),
				)
				.toBeInstanceOf(WarehouseConfigError)

			// preserves server-side failures on caller SQL
			for (const [type, code] of [
				["MEMORY_LIMIT_EXCEEDED", undefined],
				["TOO_MANY_PARTS", undefined],
				["NOT_ENOUGH_SPACE", undefined],
				["CANNOT_ALLOCATE_MEMORY", undefined],
				["UNKNOWN_EXCEPTION", undefined],
				[undefined, "241"],
				[undefined, "159"],
			] as const) {
				const mapped = classify(
					"rawSqlQuery",
					{
						message: "HTTP 400: [Error] the cluster gave up. status: 400",
						type,
						code,
						status: 400,
					},
					"caller",
				)
				expect.soft(mapped, String(type)).not.toBeInstanceOf(WarehouseInvalidSqlError)
			}
		})
	})

	it("auth", () => {
		// classifies the auth ClickHouse type
		expect(classify("p", { message: "nope", type: "AUTHENTICATION_FAILED" })).toBeInstanceOf(
			WarehouseAuthError,
		)

		{
			// classifies a 401 leaked in the message and keeps the status
			const mapped = classify("p", "Request failed with status 401")
			expect(mapped).toBeInstanceOf(WarehouseAuthError)
			expect(mapped).toMatchObject({ upstreamStatus: 401 })
		}
		{
			// classifies Tinybird's invalid-token workspace-not-found message
			const mapped = classify(
				"p",
				"invalid authentication token. Workspace not found, make sure you use the token host",
			)
			expect(mapped).toBeInstanceOf(WarehouseAuthError)
		}
	})

	it("config", () => {
		// Authorship decides who a missing table indicts. Maple-generated SQL can
		// testify that the warehouse is pointed somewhere wrong; the same complaint
		// about SQL the caller wrote is a typo in their query.
		// classifies an unknown-database ClickHouse type in Maple-authored SQL
		expect(classify("p", { message: "x", type: "UNKNOWN_DATABASE" }, "maple")).toBeInstanceOf(
			WarehouseConfigError,
		)

		// classifies an unknown-database message in Maple-authored SQL
		expect(classify("p", "Code: 81. unknown database 'foo'", "maple")).toBeInstanceOf(
			WarehouseConfigError,
		)

		// blames the author, not the warehouse, for a table the caller invented
		// `maple query "SELECT … FROM spans"` used to come back as a config
		// error, telling someone who mistyped a table name that their warehouse
		// was misconfigured.
		expect(classify("p", { message: "x", type: "UNKNOWN_TABLE" }, "caller")).toBeInstanceOf(
			WarehouseInvalidSqlError,
		)
		expect(classify("p", "Code: 60. DB::Exception: Table default.spans does not exist.")).toBeInstanceOf(
			WarehouseInvalidSqlError,
		)
	})

	describe("client", () => {
		it("classifies a SyntaxError", () => {
			expect(classify("p", new SyntaxError("Unexpected token < in JSON"))).toBeInstanceOf(
				WarehouseClientError,
			)
		})
	})
})

it("cleanErrorMessage", () => {
	{
		// retains the authentication diagnostic without the echoed token
		const message =
			"invalid authentication token. Invalid token b'opaque-secret': Signature verification failed"
		expect(cleanErrorMessage(message)).toBe(
			"invalid authentication token. Invalid token b'[redacted]': Signature verification failed",
		)
		const classified = classify("alertRawQuery", new Error(message))
		expect(classified).toBeInstanceOf(WarehouseAuthError)
		expect(classified.message).not.toContain("opaque-secret")
		expect(String(classified.cause)).not.toContain("opaque-secret")
	}
	{
		// redacts JWTs from both generic failures and HTML fallbacks
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature"
		const cause = new Error(`Request failed with bearer ${jwt}`)
		const error = toWarehouseQueryError("alertRawQuery", cause)
		expect.soft(error.message).toBe("Request failed with bearer [redacted]")
		expect.soft(String(error.cause)).not.toContain(jwt)
		expect.soft(cleanErrorMessage(`<html>${jwt}</html>`)).not.toContain(jwt)
	}
	{
		// redacts Basic/Bearer tokens and auth header values from driver errors
		const basic = "cmVhZGVyOnMzY3JldC1wdw=="
		const bearer = "sk_live_abc123456789"
		const cfSecret = "cf-super-secret-value"
		const cfId = "cf-client-id-12345"
		const chKey = "ch-password-98765"
		const raw =
			`Upstream failed: Authorization: Basic ${basic}, Bearer ${bearer}, ` +
			`cf-access-client-secret: ${cfSecret}, CF-Access-Client-Id=${cfId}, ` +
			`X-ClickHouse-Key: ${chKey}`
		const cleaned = cleanErrorMessage(raw)
		expect.soft(cleaned).not.toContain(basic)
		expect.soft(cleaned).not.toContain(bearer)
		expect.soft(cleaned).not.toContain(cfSecret)
		expect.soft(cleaned).not.toContain(cfId)
		expect.soft(cleaned).not.toContain(chKey)
		expect.soft(cleaned).toContain("Bearer [redacted]")
		expect.soft(cleaned).toContain("cf-access-client-secret: [redacted]")
		expect.soft(cleaned).toContain("CF-Access-Client-Id=[redacted]")

		const classified = classify("testPipe", new Error(`Authorization: Basic ${basic}`))
		expect.soft(classified.message).not.toContain(basic)
		expect.soft(String(classified.cause)).not.toContain(basic)
	}
	{
		// strips a leaked nginx HTML body
		const cleaned = cleanErrorMessage(
			"Request failed with status 503: <html><head><title>503 Service Temporarily Unavailable</title></head><body><center><h1>503</h1></center></body></html>",
		)
		expect.soft(cleaned).not.toContain("<")
		expect.soft(cleaned).toBe("Request failed with status 503")
	}
})

describe("mapWarehouseError on structured driver errors", () => {
	const driver = (
		fields: Omit<ConstructorParameters<typeof WarehouseDriverError>[0], "message"> & { message?: string },
	) => new WarehouseDriverError({ message: "boom", ...fields })

	it("recognizes gateway timeouts from upstream codes", () => {
		for (const author of ["caller", "maple"] as const) {
			const mapped = mapWarehouseError(
				"p",
				driver({
					reason: "server",
					status: 503,
					code: "503",
					message: "HTTP 503: Query execution failed due to high load or a backend issue.",
				}),
				author,
			)
			expect(mapped, String(author)).toBeInstanceOf(WarehouseUpstreamError)
			expect(mapped, String(author)).toMatchObject({ upstreamStatus: 503, clickhouseCode: "503" })
		}

		// classifies a 401 with no ClickHouse identity as an auth failure
		const mapped = mapWarehouseError("p", driver({ reason: "server", status: 401 }))
		expect(mapped).toBeInstanceOf(WarehouseAuthError)
		expect(mapped).toMatchObject({ upstreamStatus: 401 })

		// keeps the driver error as the cause when nothing was redacted
		const error = driver({ reason: "server", status: 500 })
		expect.soft(mapWarehouseError("p", error).cause).toBe(error)
	})
})

describe("WarehouseDriverError.fromUnknown", () => {
	it("marks a SyntaxError as a protocol failure", () => {
		expect(WarehouseDriverError.fromUnknown(new SyntaxError("Unexpected token <")).reason).toBe(
			"protocol",
		)
	})
})
