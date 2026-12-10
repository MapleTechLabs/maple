import { describe, expect, it } from "vitest"
import {
	chPattern,
	chRedactChain,
	computeFingerprintInputs,
	CUSTOM_FINGERPRINT_ATTRIBUTE,
	CUSTOM_FINGERPRINT_MAX_CHARS,
	CUSTOM_FINGERPRINT_REDACTIONS,
	EFFECT_SPAN_FRAME_MARKER,
	ERROR_MSG_REDACTIONS,
	FINGERPRINT_HASH_SALT,
	LIBRARY_FRAME_PATTERN,
	PREVIOUS_ERROR_MSG_REDACTIONS,
	PREVIOUS_FINGERPRINT_HASH_SALT,
	PREVIOUS_FRAME_LINE_PATTERN,
	PREVIOUS_FRAME_REDACTIONS,
	resolveCustomFingerprint,
	FRAME_LINE_PATTERN,
	FRAME_REDACTIONS,
	INTERNAL_FRAME_PATTERN,
	JSON_TYPE_VALUE_REDACTIONS,
	JSON_VALUE_REDACTIONS,
	MAX_FINGERPRINT_FRAMES,
	MAX_NORMALIZED_FRAMES,
	MSG_SCAN_CHARS,
	MSG_SIGNATURE_CHARS,
	NAMESPACED_TYPE_MAX_FRAMES,
	SCHEMA_PATH_LINE_PATTERN,
	SPAN_NAME_FRAME_PATTERN,
} from "./fingerprint"
import { ERROR_EVENTS_MV_SQL } from "./materializations"
import { Array as Arr, Option, String as Str } from "effect"

describe("maple.fingerprint override", () => {
	const nodeError = (fn: string, message: string, customFingerprint?: string) => {
		const event = {
			exceptionType: "PaymentError",
			exceptionStacktrace: `PaymentError: ${message}\n    at ${fn} (/app/src/pay.ts:4:2)`,
			statusMessage: message,
		}
		return computeFingerprintInputs(
			customFingerprint === undefined ? event : { ...event, customFingerprint },
		)
	}

	it("groups different stacks and messages by the user key alone", () => {
		const a = nodeError("charge", "card 4242 declined", "checkout-payment-declined")
		const b = nodeError("refund", "issuer timeout", "  checkout-payment-declined\n")
		expect(a.hashInputs).toEqual([CUSTOM_FINGERPRINT_ATTRIBUTE, "checkout-payment-declined"])
		expect(b.hashInputs).toEqual(a.hashInputs)
	})

	it("leaves the display fields as the algorithm computes them", () => {
		const custom = nodeError("charge", "card declined", "checkout")
		const plain = nodeError("charge", "card declined")
		expect({ ...custom, hashInputs: [], previousHashInputs: [] }).toEqual({
			...plain,
			hashInputs: [],
			previousHashInputs: [],
		})
	})

	it("falls back to the computed inputs, salt included, when the key is blank", () => {
		const blank = nodeError("charge", "card declined", " \t ")
		expect(blank.hashInputs).toEqual([
			"PaymentError",
			blank.fpFrames,
			blank.msgSignature,
			FINGERPRINT_HASH_SALT,
		])
		expect(nodeError("charge", "card declined").hashInputs).toEqual(blank.hashInputs)
	})

	it("reads the span's key when the event's is absent, empty or blank after trimming", () => {
		expect(resolveCustomFingerprint(undefined, "span")).toBe("span")
		expect(resolveCustomFingerprint("", "span")).toBe("span")
		expect(resolveCustomFingerprint(" \t\n\r ", "span")).toBe("span")
		expect(resolveCustomFingerprint(" \t ", undefined)).toBeUndefined()
	})

	it("reads a nonblank event key, padding kept for the trim, before the span's", () => {
		expect(resolveCustomFingerprint("  event\n", "span")).toBe("  event\n")
		const inputs = nodeError("charge", "x", resolveCustomFingerprint("  event\n", "span"))
		expect(inputs.hashInputs).toEqual([CUSTOM_FINGERPRINT_ATTRIBUTE, "event"])
	})

	it("caps the key by code point", () => {
		const long = nodeError("charge", "x", Str.repeat(CUSTOM_FINGERPRINT_MAX_CHARS + 50)("😀"))
		expect(long.hashInputs[1]).toBe(Str.repeat(CUSTOM_FINGERPRINT_MAX_CHARS)("😀"))
	})
})

describe("error fingerprint normalization", () => {
	it("extracts and normalizes top 3 Node.js frames", () => {
		const stack = Arr.join(
			[
				"TypeError: Cannot read properties of undefined (reading 'id')",
				"    at getUser (/app/src/users.ts:42:18)",
				"    at handler (/app/src/routes/user.ts:17:21)",
				"    at process (/app/src/server.ts:88:12)",
				"    at Server._events (internal/server.js:512:9)",
			],
			"\n",
		)

		const result = computeFingerprintInputs({
			exceptionType: "TypeError",
			exceptionStacktrace: stack,
			statusMessage: "",
		})

		expect(result.topFrame).toBe("    at getUser (/app/src/users.ts)")
		expect(Str.split("\n")(result.fpFrames)).toHaveLength(3)
		expect(result.fpFrames).toContain("getUser")
		expect(result.fpFrames).toContain("handler")
		expect(result.fpFrames).toContain("process")
		expect(result.msgSignature).toBe("")
	})

	it("skips Python 'Traceback' header and picks the File lines", () => {
		const stack = Arr.join(
			[
				"Traceback (most recent call last):",
				'  File "/app/main.py", line 42, in get_user',
				"    user = db.query(user_id)",
				'  File "/app/db.py", line 101, in query',
				"    raise ValueError(f'bad id {user_id}')",
				"ValueError: bad id 12345",
			],
			"\n",
		)

		const result = computeFingerprintInputs({
			exceptionType: "ValueError",
			exceptionStacktrace: stack,
			statusMessage: "",
		})

		// Header line is skipped; Python prints the raise site last, so it is read first.
		expect(result.topFrame).toBe('  File "/app/db.py", , in query')
		expect(result.fpFrames).toContain("/app/main.py")
		expect(result.topFrame).not.toMatch(/line 42/)
	})

	it("strips Java line numbers and keeps frame identifiers", () => {
		const stack = Arr.join(
			[
				'java.lang.NullPointerException: Cannot invoke "String.length()"',
				"\tat com.example.UserService.getUser(UserService.java:45)",
				"\tat com.example.UserController.handle(UserController.java:23)",
				"\tat com.example.Main.main(Main.java:12)",
			],
			"\n",
		)

		const result = computeFingerprintInputs({
			exceptionType: "java.lang.NullPointerException",
			exceptionStacktrace: stack,
			statusMessage: "",
		})

		expect(result.topFrame).toContain("UserService.getUser")
		expect(result.topFrame).toContain("UserService.java)")
		expect(result.topFrame).not.toMatch(/:45/)
		expect(Str.split("\n")(result.fpFrames)).toHaveLength(3)
	})

	it("ignores language-specific header lines that have no :NUMBER", () => {
		const stack = Arr.join(
			[
				"RuntimeError: something went wrong 0xdeadbeef",
				"\tat main.go:10 +0x1234",
				"\tat runtime.go:50 +0x5678",
			],
			"\n",
		)

		const result = computeFingerprintInputs({
			exceptionType: "RuntimeError",
			exceptionStacktrace: stack,
			statusMessage: "",
		})

		// Header ("RuntimeError: ...") contains no :NUMBER and is skipped.
		expect(result.topFrame).toContain("main.go")
		expect(result.topFrame).not.toContain("RuntimeError")
		expect(result.fpFrames).not.toMatch(/0x[0-9a-fA-F]+/)
	})

	it("produces stable fpFrames under line-number churn", () => {
		const stackA = "    at f (/a.ts:10:5)\n    at g (/b.ts:20:5)"
		const stackB = "    at f (/a.ts:99:1)\n    at g (/b.ts:200:9)"

		const a = computeFingerprintInputs({
			exceptionType: "Error",
			exceptionStacktrace: stackA,
			statusMessage: "",
		})
		const b = computeFingerprintInputs({
			exceptionType: "Error",
			exceptionStacktrace: stackB,
			statusMessage: "",
		})

		expect(a.fpFrames).toBe(b.fpFrames)
	})

	it("produces stable fpFrames under trace/span id churn in the frame line", () => {
		// The real defect behind 634 duplicate @maple/cli/IngestRejected issues: the
		// first stack line carried a trace id, and only `:<line>` was redacted.
		const stackA =
			"    at ingest (/app/cli.ts:10:5) traceId=4bf92f3577b34da6a3ce929d0e0e4736 req=1048576\n    at g (/b.ts:20:5)"
		const stackB =
			"    at ingest (/app/cli.ts:10:5) traceId=00f067aa0ba902b7a1b2c3d4e5f60718 req=2097152\n    at g (/b.ts:20:5)"

		const a = computeFingerprintInputs({
			exceptionType: "IngestRejected",
			exceptionStacktrace: stackA,
			statusMessage: "",
		})
		const b = computeFingerprintInputs({
			exceptionType: "IngestRejected",
			exceptionStacktrace: stackB,
			statusMessage: "",
		})

		expect(a.fpFrames).toBe(b.fpFrames)
		expect(a.topFrame).toBe(b.topFrame)
		expect(a.fpFrames).not.toMatch(/[0-9a-fA-F]{8,}/)
	})

	it("keeps the callers apart when a library frame throws", () => {
		const shared = "    at JSON.parse (/node_modules/json/index.js:5:10)"
		const stackA = `${shared}\n    at loadConfig (/app/config.ts:42:5)`
		const stackB = `${shared}\n    at loadUser (/app/user.ts:99:3)`

		const a = computeFingerprintInputs({
			exceptionType: "SyntaxError",
			exceptionStacktrace: stackA,
			statusMessage: "",
		})
		const b = computeFingerprintInputs({
			exceptionType: "SyntaxError",
			exceptionStacktrace: stackB,
			statusMessage: "",
		})

		// The library frame is skipped, so each issue is named by the app frame that called it.
		expect(a.topFrame).toBe("    at loadConfig (/app/config.ts)")
		expect(b.topFrame).toBe("    at loadUser (/app/user.ts)")
	})

	describe("in-app frames", () => {
		const inputs = (exceptionStacktrace: string) =>
			computeFingerprintInputs({ exceptionType: "Error", exceptionStacktrace, statusMessage: "boom" })

		it("groups a throw inside a dependency by the app frames that called it", () => {
			// A library's internals (which helper threw, after an upgrade) are not a new bug.
			const caller =
				"    at saveOrder (/app/src/orders.ts:42:5)\n    at handle (/app/src/routes.ts:9:1)"
			const a = inputs(`    at validate (/app/node_modules/zod/lib/index.js:1:1)\n${caller}`)
			const b = inputs(`    at parse (/app/node_modules/zod/lib/types.js:2:2)\n${caller}`)
			expect(a.fpFrames).toBe(b.fpFrames)
			expect(a.fpFrames).toBe(
				"    at saveOrder (/app/src/orders.ts)\n    at handle (/app/src/routes.ts)",
			)
		})

		it("skips stdlib and dependency frames in every runtime it knows", () => {
			const python = inputs(
				Arr.join(
					[
						"Traceback (most recent call last):",
						'  File "/app/main.py", line 10, in run',
						'  File "/usr/local/lib/python3.12/json/decoder.py", line 3, in decode',
						'  File "/usr/local/lib/python3.12/site-packages/requests/api.py", line 5, in get',
					],
					"\n",
				),
			)
			expect(python.fpFrames).toBe('  File "/app/main.py", , in run')
			const jvm = inputs(
				Arr.join(
					[
						"\tat java.util.HashMap.get(HashMap.java:10)",
						"\tat com.acme.Orders.load(Orders.java:42)",
					],
					"\n",
				),
			)
			expect(jvm.fpFrames).toBe("\tat com.acme.Orders.load(Orders.java)")
		})

		it("keeps every frame of a stack that never enters app code", () => {
			const stack =
				"    at first (/app/node_modules/x/a.js:1:1)\n    at second (/app/node_modules/x/b.js:2:2)"
			expect(inputs(stack).fpFrames).toBe(
				"    at first (node_modules/x/a.js)\n    at second (node_modules/x/b.js)",
			)
		})

		it("hashes the previous version's frames and message for the re-key", () => {
			const result = computeFingerprintInputs({
				exceptionType: "Error",
				exceptionStacktrace:
					"    at JB (/app/dist/entry.js:1:1)\n    at saveOrder (/app/src/orders.ts:42:5)",
				statusMessage: "StatusCode error (503 GET https://api.dev/v3/apps/PZN8GVZLF8/reviews)",
			})
			expect(result.hashInputs).toEqual([
				"Error",
				"    at (/app/dist/entry.js)\n    at saveOrder (/app/src/orders.ts)",
				"StatusCode error (5xx GET /v#/apps/#/reviews)",
				FINGERPRINT_HASH_SALT,
			])
			expect(result.previousHashInputs).toEqual([
				"Error",
				"    at JB (/app/dist/entry.js)\n    at saveOrder (/app/src/orders.ts)",
				"StatusCode error (5xx GET /v#/apps/PZN#GVZLF#/reviews)",
				PREVIOUS_FINGERPRINT_HASH_SALT,
			])
		})
	})

	describe("frame shape matching", () => {
		// Every case here is a real production stack that the old
		// "contains :NUMBER" rule accepted as a frame, putting variable text into
		// the hash. Together they accounted for ~66k of 68.5k fingerprints.

		it("does not treat Drizzle's params line as a frame", () => {
			// The params line carries the actual row values — uuid, org id, customer
			// email, branch names, timestamps — so one bug became one issue per row:
			// 15,051 fingerprints for 13 real call sites.
			const stack = Arr.join(
				[
					'@maple/api/lib/DatabaseError: Failed query: insert into "planetscale_events"',
					"params: e6261d5f-bee7-4f98-a313-42cb91f5f5bc,org_3AuiNC,deploy_request.opened,36,david@superwall.com,2026-08-05T00:30:19.311Z",
					"    at toDatabaseError (worker.js:1542:13655)",
					"    at worker.js:14:7233",
				],
				"\n",
			)

			const result = computeFingerprintInputs({
				exceptionType: "@maple/api/lib/DatabaseError",
				exceptionStacktrace: stack,
				statusMessage: "",
			})

			expect(result.topFrame).toContain("toDatabaseError")
			expect(result.fpFrames).not.toContain("params:")
			expect(result.fpFrames).not.toContain("@superwall.com")
		})

		it("does not treat a multi-line SQL body as frames", () => {
			// `from (values ($2::text, ...))` matched the Ruby `from ` alternative
			// until it was required to carry a `path:line`.
			const stack = Arr.join(
				[
					"@maple/api/lib/DatabaseError: Failed query: update x",
					"\t\t\t\tfrom (values ($2::text, $3::timestamptz, $4::integer)) as v(id, seen, cnt)",
					"    at toDatabaseError (worker.js:1542:13655)",
				],
				"\n",
			)

			const result = computeFingerprintInputs({
				exceptionType: "@maple/api/lib/DatabaseError",
				exceptionStacktrace: stack,
				statusMessage: "",
			})

			expect(result.topFrame).toContain("toDatabaseError")
			expect(result.fpFrames).not.toContain("values")
		})

		it("does not treat the `Type: message` header as a frame", () => {
			// `Code: 62` and `position 1628` made the header look frame-shaped, so
			// the embedded query text entered the hash: 19,667 fingerprints for 23
			// real call sites.
			const header =
				'@maple/cli/IngestRejected: chDB insert (traces): Code: 62. Syntax error: failed at position 1628 (\'{"start_time":"2026-08-15 14:32:11"}\')'
			const stack = Arr.join([header, "    at <anonymous> (/$bunfs/root/maple:61585:39)"], "\n")

			const result = computeFingerprintInputs({
				exceptionType: "@maple/cli/IngestRejected",
				exceptionStacktrace: stack,
				statusMessage: "",
			})

			expect(result.topFrame).toBe("    at <anonymous> (maple)")
			expect(result.fpFrames).not.toContain("position")
			expect(result.fpFrames).not.toContain("start_time")
		})

		it("groups the same bug across preview hosts and redeploys", () => {
			// Vite rewrites the 8-char content hash on every build, and preview
			// deploys serve from their own host; on the old rule each combination
			// was a separate issue for the same bug.
			const a = computeFingerprintInputs({
				exceptionType: "HttpClientError",
				exceptionStacktrace:
					"    at catch (https://app.maple.dev/assets/atom-client-eWeX5omb.js:1:2)",
				statusMessage: "",
			})
			const b = computeFingerprintInputs({
				exceptionType: "HttpClientError",
				exceptionStacktrace:
					"    at catch (https://app-pr-246.maple.dev/assets/atom-client-DpaqQq9R.js:9:9)",
				statusMessage: "",
			})

			expect(a.fpFrames).toBe(b.fpFrames)
			expect(a.fpFrames).toContain("/assets/atom-client.js")
		})

		it("accepts a Firefox/Safari `func@url:line:col` frame", () => {
			const result = computeFingerprintInputs({
				exceptionType: "TypeError",
				exceptionStacktrace: "getUser@https://app.maple.dev/assets/index-s17g7I3p.js:42:18",
				statusMessage: "",
			})

			expect(result.topFrame).toBe("getUser@/assets/index.js")
		})

		it("falls back to the signature when a stack has no frame-shaped lines", () => {
			const result = computeFingerprintInputs({
				exceptionType: "SomeError",
				exceptionStacktrace: "SomeError: everything is on fire at 12:30",
				statusMessage: "everything is on fire at 12:30",
			})

			expect(result.fpFrames).toBe("")
			expect(result.msgSignature).toBe("everything is on fire at #:#")
		})
	})

	describe("message signature", () => {
		it("redacts IDs and numbers from StatusMessage when no stack is present", () => {
			const result = computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "",
				statusMessage: "failed to load user 12345 from tenant abcdef1234",
			})

			expect(result.fpFrames).toBe("")
			expect(result.msgSignature).toBe("failed to load user # from tenant #")
		})

		it("groups two status-only errors with the same shape but different IDs", () => {
			const a = computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "",
				statusMessage: "db timeout on query 42",
			})
			const b = computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "",
				statusMessage: "db timeout on query 9999",
			})

			expect(a.msgSignature).toBe(b.msgSignature)
		})

		it("still computes the signature when only an exception type is present (no frames)", () => {
			// Previously the signature was gated on exceptionType === "", which let
			// generic types like "HttpServerError" or "Error" monopolize one bucket
			// per service. With frames absent, the normalized message must
			// differentiate occurrences regardless of whether a type was set.
			const result = computeFingerprintInputs({
				exceptionType: "TimeoutError",
				exceptionStacktrace: "",
				statusMessage: "db timeout 12345",
			})

			expect(result.msgSignature).toBe("db timeout #")
		})

		it("splits a generic ExceptionType bucket by normalized StatusMessage", () => {
			const a = computeFingerprintInputs({
				exceptionType: "HttpServerError",
				exceptionStacktrace: "",
				statusMessage: "RouteNotFound (GET /robots.txt)",
			})
			const b = computeFingerprintInputs({
				exceptionType: "HttpServerError",
				exceptionStacktrace: "",
				statusMessage: "RequestParseError (POST /api/query): body too large",
			})

			expect(a.msgSignature).not.toBe(b.msgSignature)
			expect(b.msgSignature).toContain("/api/query")
		})

		it("folds every unmatched path into one route-not-found issue per method", () => {
			// Scanners probe hundreds of paths; each used to mint its own issue.
			const signature = (statusMessage: string) =>
				computeFingerprintInputs({
					exceptionType: "HttpServerError",
					exceptionStacktrace: "",
					statusMessage,
				}).msgSignature
			for (const [a, b] of [
				[
					"RouteNotFound (GET /.env)",
					"RouteNotFound (GET /wp-content/plugins/x/connector.php?lang=en)",
				],
				["Cannot GET /.git/index", "Cannot GET /admin/phpmyadmin/"],
				["Route GET:/.env not found", "Route GET:/backup.sql not found"],
				['No route found for "GET https://x.dev/.env"', 'No route found for "GET /a (b)"'],
			] as const) {
				expect(signature(a)).toBe(signature(b))
			}
			expect(signature("RouteNotFound (GET /.env)")).not.toBe(signature("RouteNotFound (POST /.env)"))
			// The fold ends at the path: a cause on the next line still separates two bugs.
			for (const prefix of [
				"Cannot GET /missing",
				"RouteNotFound (GET /missing)",
				"Route GET:/missing not found",
			]) {
				expect(signature(`${prefix}\nDatabaseTimeout`)).not.toBe(
					signature(`${prefix}\nPermissionDenied`),
				)
			}
			expect(signature('No route found for "GET /a\nDatabaseTimeout"')).not.toBe(
				signature('No route found for "GET /a\nPermissionDenied"'),
			)
		})

		it("splits a malformed-ExceptionType bucket (JSON-prefix leak) by message", () => {
			// Regression guard: if upstream instrumentation ever leaks a truncated
			// JSON prefix like `{ "type"` into exception.type, distinct underlying
			// errors must still produce distinct signatures.
			const a = computeFingerprintInputs({
				exceptionType: '{ "type"',
				exceptionStacktrace: "",
				statusMessage: "StripeCardError: card_declined for customer cus_abc",
			})
			const b = computeFingerprintInputs({
				exceptionType: '{ "type"',
				exceptionStacktrace: "",
				statusMessage: "StripeInvalidRequestError: No such price: price_xyz",
			})

			expect(a.msgSignature).not.toBe(b.msgSignature)
		})

		it("computes the signature even when frames are present", () => {
			// The signature is folded in ALWAYS. A bundled runtime minifies every
			// module into one file, so two different bugs in the same Worker share
			// their top three frames; without the signature they collapse into one
			// issue (25 distinct DatabaseError bugs did exactly that in production).
			const result = computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "    at f (/a.ts:10:5)",
				statusMessage: "status only 123",
			})

			expect(result.msgSignature).toBe("status only #")
		})

		it("collapses a query string, which is pure value", () => {
			const sig = (url: string) =>
				computeFingerprintInputs({
					exceptionType: "TransportError",
					exceptionStacktrace: "",
					statusMessage: `Transport error (GET ${url})`,
				}).msgSignature

			expect(sig("/api/traces?org=acme&cursor=deadbeefcafe")).toBe(
				sig("/api/traces?org=wayne&cursor=0f8fad5bd9cb"),
			)
			// The route itself still separates two different endpoints failing.
			expect(sig("/api/traces?org=acme")).not.toBe(sig("/api/spans?org=acme"))
		})

		it("collapses a quoted path but keeps a quoted identifier", () => {
			const sig = (message: string) =>
				computeFingerprintInputs({
					exceptionType: "StoreError",
					exceptionStacktrace: "",
					statusMessage: message,
				}).msgSignature

			// A path in quotes is a value: two developers' stores are one bug.
			expect(sig("cannot open '/Users/ada/.maple/store/local.db'")).toBe(
				sig("cannot open '/Users/grace/.maple/store/local.db'"),
			)
			// A quoted schema identifier is bounded, and naming it is the signal.
			expect(sig("column 'occurrence_count' missing")).not.toBe(
				sig("column 'fingerprint_hash' missing"),
			)
		})

		it("collapses a long opaque token in quotes", () => {
			const sig = (token: string) =>
				computeFingerprintInputs({
					exceptionType: "AuthError",
					exceptionStacktrace: "",
					statusMessage: `rejected key '${token}'`,
				}).msgSignature

			expect(sig("mk_live_QZmxNbPvWyKdTgHsRjLcVuAeXo")).toBe(sig("mk_live_JpFwTnBkYdSaHgMzXeRvCuLqOi"))
		})

		it("does not let an apostrophe in prose swallow the rest of the message", () => {
			const result = computeFingerprintInputs({
				exceptionType: "DatabaseError",
				exceptionStacktrace: "",
				statusMessage: `Table 'orders' doesn't exist in schema '/tenants/acme/public'`,
			})

			// The trailing quoted path is redacted; the prose and the bounded
			// identifier either side of it survive intact.
			expect(result.msgSignature).toContain("Table 'orders' doesn")
			expect(result.msgSignature).toContain("'#'")
			expect(result.msgSignature).not.toContain("acme")
		})

		it("separates two bugs that share identical minified frames", () => {
			const frames = "    at toDatabaseError (worker.js:1542:13655)\n    at worker.js:14:7233"
			const a = computeFingerprintInputs({
				exceptionType: "DatabaseError",
				exceptionStacktrace: frames,
				statusMessage: 'Failed query: insert into "planetscale_events"',
			})
			const b = computeFingerprintInputs({
				exceptionType: "DatabaseError",
				exceptionStacktrace: frames,
				statusMessage: 'Failed query: insert into "anomaly_detector_states"',
			})

			expect(a.fpFrames).toBe(b.fpFrames)
			expect(a.msgSignature).not.toBe(b.msgSignature)
		})

		it("truncates long StatusMessage to 120 characters after redaction", () => {
			const long = Str.repeat(500)("x")
			const result = computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "",
				statusMessage: long,
			})

			expect(result.msgSignature.length).toBeLessThanOrEqual(120)
		})

		it("keeps the route but drops the origin, so preview hosts share one issue", () => {
			const a = computeFingerprintInputs({
				exceptionType: "HttpClientError",
				exceptionStacktrace: "",
				statusMessage: "Transport error (POST https://app.maple.dev/api/query-engine/overview)",
			})
			const b = computeFingerprintInputs({
				exceptionType: "HttpClientError",
				exceptionStacktrace: "",
				statusMessage:
					"Transport error (POST https://app-pr-246.maple.dev/api/query-engine/overview)",
			})

			expect(a.msgSignature).toBe(b.msgSignature)
			expect(a.msgSignature).toContain("/api/query-engine/overview")
		})

		it("collapses a home-directory path to PATH, so two users' stores are one bug", () => {
			const a = computeFingerprintInputs({
				exceptionType: "IngestRejected",
				exceptionStacktrace: "",
				statusMessage: "Cannot open file /Users/riordan/.maple/data/store: No space left on device",
			})
			const b = computeFingerprintInputs({
				exceptionType: "IngestRejected",
				exceptionStacktrace: "",
				statusMessage:
					"Cannot open file /Users/juanbermudez/.maple/data/store: No space left on device",
			})

			expect(a.msgSignature).toBe(b.msgSignature)
			expect(a.msgSignature).toBe("Cannot open file PATH: No space left on device")
		})

		it("redacts an email address out of the signature", () => {
			// Drizzle's `params:` line put customer emails into the fingerprint and
			// into error_issues.top_frame. Frame shape matching keeps that line out
			// of the hash; this keeps an address out of the signature too.
			const result = computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "",
				statusMessage: "insert failed for david@superwall.com",
			})

			expect(result.msgSignature).not.toContain("@superwall.com")
			expect(result.msgSignature).toBe("insert failed for EMAIL")
		})
	})

	describe("JSON-object signature (key-name-agnostic)", () => {
		const sig = (statusMessage: string) =>
			computeFingerprintInputs({ exceptionType: "", exceptionStacktrace: "", statusMessage })
				.msgSignature

		it("builds a sorted key=value signature over all top-level keys", () => {
			expect(
				sig(
					'{"type":"https://e/rate-limit","title":"Rate limited","detail":"retry in 5s","status":429}',
				),
			).toBe('detail="retry in #s"|status=#|title="Rate limited"|type="/rate-limit"')
		})

		it("keeps a problem type's path, which names the failure when the title is generic", () => {
			const problem = (type: string) => sig(JSON.stringify({ type, title: "Request failed" }))

			expect(problem("https://errors.example/problems/card-declined")).not.toBe(
				problem("https://errors.example/problems/limit-exceeded"),
			)
			expect(problem("https://a.example/problems/card-declined")).toBe(
				problem("https://b.example/problems/card-declined"),
			)
		})

		it("is insensitive to key order", () => {
			expect(sig('{"title":"X","code":"E1"}')).toBe(sig('{"code":"E1","title":"X"}'))
		})

		it("is robust to volatile numeric/hex ids in values", () => {
			expect(sig('{"detail":"retry user 12345 in 5s"}')).toBe(sig('{"detail":"retry user 99 in 5s"}'))
			expect(sig('{"id":"a1b2c3d4e5f6"}')).toBe(sig('{"id":"ffffffffffff"}'))
		})

		it("splits on differing static field wording (intended)", () => {
			expect(sig('{"detail":"disk full"}')).not.toBe(sig('{"detail":"out of memory"}'))
		})

		it("forms a signature from whatever keys exist (no common key required)", () => {
			expect(sig('{"foo":"bar"}')).toBe('foo="bar"')
		})

		it("falls back to plain redaction for arrays (not an object)", () => {
			expect(sig("[1,2,3]")).toBe("[#,#,#]")
		})

		it("uses the JSON signature even when frames are present", () => {
			expect(
				computeFingerprintInputs({
					exceptionType: "",
					exceptionStacktrace: "    at f (/a.ts:10:5)",
					statusMessage: '{"title":"Rate limited"}',
				}).msgSignature,
			).toBe('title="Rate limited"')
		})
	})

	describe("value-aware label", () => {
		const label = (statusMessage: string, exceptionType = "") =>
			computeFingerprintInputs({ exceptionType, exceptionStacktrace: "", statusMessage }).label

		it("prefers the exception type when present", () => {
			expect(label('{"title":"Rate limited"}', "TimeoutError")).toBe("TimeoutError")
		})

		it("reads problem+json title", () => {
			expect(label('{"type":"https://e/rate-limit","title":"Rate limited"}')).toBe("Rate limited")
		})

		it("falls back to _tag, then last path-segment of type, then 'JSON error'", () => {
			expect(label('{"_tag":"NetworkError"}')).toBe("NetworkError")
			expect(label('{"type":"https://api/errors/not_found"}')).toBe("not_found")
			expect(label('{"foo":"bar"}')).toBe("JSON error")
			expect(label("[1,2,3]")).toBe("JSON error")
		})

		it("labels Effect ParseError by first field", () => {
			expect(label("{ readonly userId: string }")).toBe("Schema parse error: userId")
			expect(label("Expected string\n└─ at index 0")).toBe("Schema parse error")
		})

		it("cuts legacy messages at the first delimiter (in order)", () => {
			expect(label("TypeError: undefined is not a function")).toBe("TypeError")
			expect(label("RouteNotFound (GET /robots.txt)")).toBe("RouteNotFound")
			expect(label("")).toBe("Unknown Error")
		})
	})
})

describe("SQL parity", () => {
	// These tests exercise the TypeScript mirror, but production hashes come from
	// the `error_events_mv` SQL. That only proves anything if the SQL is built
	// from the same constants — it used to carry hand-copied duplicates, which
	// nothing could see drift. Assert the rendered SQL really does contain them.
	const sql = ERROR_EVENTS_MV_SQL

	it("escapes every quote and backslash when embedding a pattern in a string literal", () => {
		expect(chPattern("it's \\d+'\\")).toBe("'it\\'s \\\\d+\\'\\\\'")
	})

	it("renders the frame matcher and every redaction from the shared constants", () => {
		expect(sql).toContain(`match(line, ${chPattern(FRAME_LINE_PATTERN)})`)
		expect(sql).toContain(`match(line, ${chPattern(PREVIOUS_FRAME_LINE_PATTERN)})`)
		expect(sql).toContain(`position(line, ${chPattern(EFFECT_SPAN_FRAME_MARKER)}) = 0`)
		expect(sql).toContain(`NOT match(line, ${chPattern(SCHEMA_PATH_LINE_PATTERN)})`)
		expect(sql).toContain(`NOT match(line, ${chPattern(SPAN_NAME_FRAME_PATTERN)})`)
		expect(sql).toContain(`NOT match(line, ${chPattern(INTERNAL_FRAME_PATTERN)})`)
		// The frame limit reads _msgSig, so the signature must be defined first.
		const indexIn = (needle: string) => Option.getOrElse(Str.indexOf(needle)(sql), () => -1)
		expect(indexIn("AS _msgSig")).toBeLessThan(indexIn("AS _topFrames"))
		for (const [pattern, replacement] of [
			...FRAME_REDACTIONS,
			...JSON_TYPE_VALUE_REDACTIONS,
			...JSON_VALUE_REDACTIONS,
			...ERROR_MSG_REDACTIONS,
			...CUSTOM_FINGERPRINT_REDACTIONS,
		]) {
			const chReplacement = Str.replace(/\$([1-9])/g, "\\$1")(replacement)
			expect(sql).toContain(`${chPattern(pattern)}, ${chPattern(chReplacement)}`)
		}
	})

	it("hashes the version salt, so a FINGERPRINT_VERSION bump rotates every issue", () => {
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the salt is semantic: it rotates every issue
		expect(sql).toContain(`_msgSig, ${chPattern(FINGERPRINT_HASH_SALT)})\n          ) AS _hash`)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the previous salt is what the re-key matches on
		expect(sql).toContain(
			`_prevFpFrames, _prevMsgSig, ${chPattern(PREVIOUS_FINGERPRINT_HASH_SALT)})\n          ) AS _prevHash`,
		)
	})

	it("truncates by character in both implementations, not by byte", () => {
		// ClickHouse `substring` counts bytes while JS `slice` counts UTF-16 units,
		// so a non-ASCII message would truncate at a different point on each side.
		expect(sql).toContain(`substringUTF8(_sigText, 1, ${MSG_SCAN_CHARS})`)
		expect(sql).toContain(`substringUTF8(_msgText, 1, ${MSG_SCAN_CHARS})`)
		expect(sql).toContain(`1, ${MSG_SIGNATURE_CHARS}`)
		expect(sql).not.toMatch(/substring\((StatusMessage|_msgText|_sigText|SpanName)/)
	})

	it("keeps the frame limit in step", () => {
		expect(sql).toContain(
			`if(position(_exType, '/') > 0 AND _msgSig != '', ${NAMESPACED_TYPE_MAX_FRAMES}, ${MAX_FINGERPRINT_FRAMES}) AS _maxFrames`,
		)
	})

	it("emits patterns ClickHouse's RE2 can compile", () => {
		// RE2 rejects backreferences and lookaround; JS accepts both, so a pattern
		// written here can typecheck, pass every test above, and still fail at
		// deploy time against the warehouse.
		for (const [pattern] of [
			...FRAME_REDACTIONS,
			...JSON_VALUE_REDACTIONS,
			...ERROR_MSG_REDACTIONS,
			...CUSTOM_FINGERPRINT_REDACTIONS,
		]) {
			expect(pattern).not.toMatch(/\(\?[=!<]/)
			expect(pattern).not.toMatch(/\\[1-9]/)
		}
		expect(FRAME_LINE_PATTERN).not.toMatch(/\(\?[=!<]/)
		expect(LIBRARY_FRAME_PATTERN).not.toMatch(/\(\?[=!<]/)
	})

	it("renders the previous version's hash from the previous version's rules, in their order", () => {
		// Whole chains: a previous hash built from this version's rules names no issue.
		expect(sql).toContain(`line -> ${chRedactChain("line", PREVIOUS_FRAME_REDACTIONS)},`)
		expect(sql).toContain(
			chRedactChain(`substringUTF8(_msgText, 1, ${MSG_SCAN_CHARS})`, PREVIOUS_ERROR_MSG_REDACTIONS),
		)
		expect(chRedactChain("line", PREVIOUS_FRAME_REDACTIONS)).not.toBe(
			chRedactChain("line", FRAME_REDACTIONS),
		)
	})

	it("uses no replacement syntax beyond a group reference both engines share", () => {
		// `$1` (JS) and `\1` (ClickHouse) are the one form rendered across; `$&`,
		// `$<name>` or a literal backslash would mean different things on each side.
		for (const [pattern, replacement] of [
			...FRAME_REDACTIONS,
			...JSON_TYPE_VALUE_REDACTIONS,
			...JSON_VALUE_REDACTIONS,
			...ERROR_MSG_REDACTIONS,
		]) {
			const groups = Arr.map(Arr.fromIterable(Str.matchAll(/\$([1-9])/g)(replacement)), (m) =>
				Number(m[1]),
			)
			expect(Str.replace(/\$[1-9]/g, "")(replacement)).not.toMatch(/[$\\]/)
			const capturing = new RegExp(`${pattern}|`).exec("")?.length ?? 1
			for (const group of groups) expect(group).toBeLessThan(capturing)
		}
	})
})

describe("Apple crash frames", () => {
	// The shape `maple-swift`'s CrashReport.stacktrace renders: frame index, binary
	// name, hex address, hex offset. Unsymbolicated — MetricKit has no symbols.
	const appleStack = (frames: ReadonlyArray<[string, string, string]>) =>
		Arr.join(
			Arr.map(
				frames,
				([binary, address, offset], i) => `${i}   ${binary}   0x${address}   +0x${offset}`,
			),
			"\n",
		)

	it("matches Apple frames and strips address and offset", () => {
		const result = computeFingerprintInputs({
			exceptionType: "EXC_BAD_ACCESS",
			exceptionStacktrace: appleStack([
				["MyApp", "104112600", "1d0f0"],
				["MyApp", "1041125a0", "a112"],
				["UIKitCore", "1a2b3c4d0", "44"],
				["libdyld.dylib", "700000000", "1000"],
			]),
			statusMessage: "EXC_BAD_ACCESS (SIGSEGV)",
		})

		expect(result.topFrame).toBe("0   MyApp      +")
		expect(Str.split("\n")(result.fpFrames)).toHaveLength(MAX_FINGERPRINT_FRAMES)
		expect(result.fpFrames).toContain("UIKitCore")
		expect(result.fpFrames).not.toContain("libdyld")
	})

	it("groups the same crash site across rebuilds", () => {
		// An offset moves with any code change above it. If it survived redaction every
		// release would re-split every iOS issue.
		const before = computeFingerprintInputs({
			exceptionType: "EXC_BAD_ACCESS",
			exceptionStacktrace: appleStack([["MyApp", "104112600", "1d0f0"]]),
			statusMessage: "",
		})
		const after = computeFingerprintInputs({
			exceptionType: "EXC_BAD_ACCESS",
			exceptionStacktrace: appleStack([["MyApp", "104999999", "2f4a1"]]),
			statusMessage: "",
		})
		expect(after.fpFrames).toBe(before.fpFrames)
	})

	it("separates crash sites that differ by binary", () => {
		const inApp = computeFingerprintInputs({
			exceptionType: "EXC_BAD_ACCESS",
			exceptionStacktrace: appleStack([["MyApp", "104112600", "1d0f0"]]),
			statusMessage: "",
		})
		const inUIKit = computeFingerprintInputs({
			exceptionType: "EXC_BAD_ACCESS",
			exceptionStacktrace: appleStack([["UIKitCore", "1a2b3c4d0", "1d0f0"]]),
			statusMessage: "",
		})
		expect(inUIKit.fpFrames).not.toBe(inApp.fpFrames)
	})

	it("matches a binary name containing spaces", () => {
		// A Mach-O image name is the target's PRODUCT_NAME, and "My App" is an
		// ordinary thing to call an app. Requiring one space-free token silently
		// excluded those apps from frame matching and left them collapsed on the
		// message hash — the exact failure this alternative exists to fix.
		const result = computeFingerprintInputs({
			exceptionType: "EXC_BAD_ACCESS",
			exceptionStacktrace: Arr.join(
				["0   My App   0x104112600   +0x1d0f0", "1   My App   0x1041125a0   +0xa112"],
				"\n",
			),
			statusMessage: "",
		})
		expect(Str.split("\n")(result.fpFrames)).toHaveLength(2)
		expect(result.topFrame).toContain("My App")
		expect(result.msgSignature).toBe("")
	})

	it("does not swallow other runtimes' lines", () => {
		// The alternative is anchored on a leading frame index, so a message that merely
		// mentions an address must not be read as a frame.
		const result = computeFingerprintInputs({
			exceptionType: "Error",
			exceptionStacktrace: "Error: mapping failed at 0x1f into region",
			statusMessage: "",
		})
		expect(result.fpFrames).toBe("")
	})

	it("does not match other runtimes' address-bearing frames", () => {
		// The alternative is anchored on a leading frame index with no punctuation
		// after it, which is what keeps these out.
		for (const line of [
			" 1: 0xb09bc0 node::Abort() [node]",
			"1: 0xb09bc0 node::Abort() [node]",
			"    #00 pc 0000000000045e7c  /system/lib/libc.so",
			"   0: rust_begin_unwind",
		]) {
			const result = computeFingerprintInputs({
				exceptionType: "Error",
				exceptionStacktrace: line,
				statusMessage: "",
			})
			expect(result.fpFrames, line).toBe("")
		}
	})
})

describe("fingerprint v3", () => {
	const key = (exceptionType: string, exceptionStacktrace: string, statusMessage: string) => {
		const inputs = computeFingerprintInputs({ exceptionType, exceptionStacktrace, statusMessage })
		return `${inputs.fpFrames}\u0000${inputs.msgSignature}`
	}
	const stack = (...frames: ReadonlyArray<string>) => Arr.join(["Error: boom", ...frames], "\n")

	describe("frames", () => {
		it("keeps only the throw site for a namespaced type, so its callers are one issue", () => {
			const throwSite = "    at toUpstreamError (/app/src/upstream.ts:40:11)"
			const a = stack(
				throwSite,
				"    at listTraces (/app/src/traces.ts:12:3)",
				"    at handler (/app/src/http.ts:9:1)",
			)
			const b = stack(
				throwSite,
				"    at serviceMap (/app/src/map.ts:88:7)",
				"    at handler (/app/src/http.ts:9:1)",
			)
			const type = "@maple/http/errors/UpstreamUnavailable"

			expect(key(type, a, "upstream 503")).toBe(key(type, b, "upstream 503"))
			expect(
				computeFingerprintInputs({
					exceptionType: type,
					exceptionStacktrace: a,
					statusMessage: "upstream 503",
				}).fpFrames,
			).toBe("    at toUpstreamError (/app/src/upstream.ts)")
		})

		it("keeps all 3 frames for a namespaced type with no message, since frames are all that is left", () => {
			const throwSite = "    at fail (/app/src/fail.ts:4:1)"
			const a = stack(throwSite, "    at listTraces (/app/src/traces.ts:12:3)")
			const b = stack(throwSite, "    at serviceMap (/app/src/map.ts:88:7)")
			const type = "@maple/discord/RateLimited"

			expect(key(type, a, "")).not.toBe(key(type, b, ""))
		})

		it("ignores a schema error's key path as a frame", () => {
			const withPath = stack('  at [2]["params"]', "    at decode (/app/src/schema.ts:9:4)")

			expect(key("ParseError", withPath, "")).toBe(
				key("ParseError", stack("    at decode (/app/src/schema.ts:9:4)"), ""),
			)
		})

		it("strips file:///bundle/, repeated bundle hashes and Astro asset hashes", () => {
			const top = (line: string) =>
				computeFingerprintInputs({
					exceptionType: "Error",
					exceptionStacktrace: stack(line),
					statusMessage: "",
				}).topFrame

			expect(top("    at load (file:///bundle/worker.js:1:2)")).toBe("    at load (worker.js)")
			expect(top("    at load (https://x.dev/assets/index-AbCd1234-EfGh5678.js:1:2)")).toBe(
				"    at load (/assets/index.js)",
			)
			expect(top("    at load (https://x.dev/_astro/Layout.AbCd1234.js:1:2)")).toBe(
				"    at load (/_astro/Layout.js)",
			)
		})

		it("keeps generic TypeErrors thrown at different callers apart", () => {
			const a = stack("    at Array.map (<anonymous>)", "    at renderRows (/app/src/table.ts:10:2)")
			const b = stack("    at Array.map (<anonymous>)", "    at renderChart (/app/src/chart.ts:31:9)")
			const message = "Cannot read properties of undefined (reading 'id')"

			expect(key("TypeError", a, message)).not.toBe(key("TypeError", b, message))
		})

		it("drops Effect span frames, so span depth does not split one call path", () => {
			const plain = stack("    at query (/app/src/db.ts:5:1)", "    at load (/app/src/load.ts:7:2)")
			const withSpans = stack(
				"    at query (/app/src/db.ts:5:1)",
				"    at db.query (definition) (/app/src/db.ts:3:20)",
				"    at load (/app/src/load.ts:7:2)",
			)

			expect(key("DatabaseError", withSpans, "")).toBe(key("DatabaseError", plain, ""))
		})

		it("redacts the package version in a store path", () => {
			const at = (version: string) =>
				stack(
					`    at fail (/app/node_modules/.bun/effect@${version}/node_modules/effect/dist/Effect.js:1:1)`,
				)

			expect(key("Error", at("4.0.3"), "")).toBe(key("Error", at("4.0.4-beta.1"), ""))
			expect(
				computeFingerprintInputs({
					exceptionType: "Error",
					exceptionStacktrace: at("4.0.3"),
					statusMessage: "",
				}).topFrame,
			).toBe("    at fail (node_modules/effect/dist/Effect.js)")
		})

		it("drops location-less span frames, so an Effect span rename keeps the issue", () => {
			const httpClientError = (spanFrame: string) =>
				Arr.join(
					[
						"HttpClientError: Transport error (POST https://app.maple.dev/_api/internal/query-engine/infra-presence)",
						"    at catch (https://app.maple.dev/assets/atom-client-C8D2PDUe.js:1:16420)",
						"    at https://app.maple.dev/assets/Effect-lYjf0hDm.js:13:6044",
						spanFrame,
						"    at infraPresence (https://app.maple.dev/assets/warehouse-query-atoms-C2u8hHOl.js:1:6826)",
					],
					"\n",
				)
			const message =
				"Transport error (POST https://app.maple.dev/_api/internal/query-engine/infra-presence)"
			const before = httpClientError("    at http.client POST")

			expect(key("HttpClientError", before, message)).toBe(
				key("HttpClientError", httpClientError("    at POST"), message),
			)
			expect(
				computeFingerprintInputs({
					exceptionType: "HttpClientError",
					exceptionStacktrace: before,
					statusMessage: message,
				}).fpFrames,
			).toContain("at infraPresence")
		})

		it("still counts a Node frame with a location but no parens", () => {
			const a = stack("    at file:///app/a.js:1:2")
			const b = stack("    at file:///app/b.js:1:2")

			expect(key("Error", a, "")).not.toBe(key("Error", b, ""))
		})

		it("redacts the index in `(index N)`", () => {
			const at = (index: number) => stack(`    at Promise.all (index ${index})`)

			expect(key("Error", at(3), "")).toBe(key("Error", at(17), ""))
		})

		it("reads a Python traceback from the raise site, not the shared framework layers", () => {
			const traceback = (raiseSite: string) =>
				Arr.join(
					[
						"Traceback (most recent call last):",
						'  File "/app/.venv/lib/python3.12/site-packages/opentelemetry/instrumentation/asgi/__init__.py", line 631, in __call__',
						'  File "/app/.venv/lib/python3.12/site-packages/starlette/middleware/errors.py", line 165, in __call__',
						'  File "/app/.venv/lib/python3.12/site-packages/starlette/routing.py", line 74, in app',
						raiseSite,
						"ValueError: invalid input",
					],
					"\n",
				)

			expect(
				key("ValueError", traceback('  File "/app/orders.py", line 12, in create'), "invalid input"),
			).not.toBe(
				key("ValueError", traceback('  File "/app/users.py", line 40, in update'), "invalid input"),
			)
		})

		it("keeps a dependency frame across install roots, hoisting and version bumps", () => {
			const at = (frame: string) => key("Error", stack(frame), "")

			expect(at("    at decode (/app/node_modules/effect/dist/Schema.js:1:2)")).toBe(
				at("    at decode (file:///var/task/apps/api/node_modules/effect/dist/Schema.js:9:3)"),
			)
			expect(
				at("\tfrom /usr/local/bundle/ruby/3.3.0/gems/rack-3.1.7/lib/rack/lint.rb:5:in 'call'"),
			).toBe(at("\tfrom /app/vendor/bundle/ruby/3.4.0/gems/rack-3.2.1/lib/rack/lint.rb:8:in 'call'"))
			expect(at("\t/root/go/pkg/mod/github.com/jackc/pgx/v5@v5.5.0/conn.go:12 +0x1d")).toBe(
				at("\t/home/runner/go/pkg/mod/github.com/jackc/pgx/v5@v5.7.1/conn.go:40 +0x2a"),
			)
			expect(at('  File "/usr/local/lib/python3.11/asyncio/runners.py", line 4, in run')).toBe(
				at('  File "/usr/local/lib/python3.12/asyncio/runners.py", line 9, in run'),
			)
			expect(at("    at decode (/app/node_modules/effect/dist/Schema.js:1:2)")).not.toBe(
				at("    at decode (/app/node_modules/effect/dist/Effect.js:1:2)"),
			)
		})

		it("ignores the numbers a JVM assigns to generated classes in creation order", () => {
			const at = (n: number) =>
				key(
					"java.lang.IllegalStateException",
					stack(
						`\tat com.acme.Orders$$Lambda$${n}/0x0000000800c0b440.apply(Unknown Source)`,
						`\tat jdk.internal.reflect.GeneratedMethodAccessor${n}.invoke(Unknown Source)`,
						`\tat jdk.proxy${n % 7}/jdk.proxy${n % 7}.$Proxy${n}.save(Unknown Source)`,
					),
					"",
				)

			expect(at(123)).toBe(at(4512))
		})

		it("counts an anonymous or indented `@path:line:col` frame", () => {
			const a = stack("   @/app/src/orders.js:4:2", "   @/app/src/http.js:9:1")
			const b = stack("   @/app/src/users.js:4:2", "   @/app/src/http.js:9:1")

			expect(key("TypeError", a, "")).not.toBe(key("TypeError", b, ""))
		})
	})

	describe("message signature", () => {
		const signature = (statusMessage: string) =>
			computeFingerprintInputs({ exceptionType: "", exceptionStacktrace: "", statusMessage })
				.msgSignature

		it("cuts only the query a ClickHouse error echoes, keeping the identifier that names the bug", () => {
			const echo = (query: string) =>
				signature(
					`Code: 47. DB::Exception: Unknown expression identifier \`ServiceVersion\` in scope ${query}`,
				)

			expect(echo("SELECT ServiceVersion FROM traces")).toBe(
				"Code: #. DB::Exception: Unknown expression identifier `ServiceVersion`",
			)
			expect(echo("SELECT * FROM (SELECT ServiceVersion FROM logs)")).toBe(
				echo("SELECT ServiceVersion FROM traces"),
			)
			expect(
				signature(
					"DB::Exception: Illegal type String of argument of function plus: While processing plus(a, 1)",
				),
			).toBe("DB::Exception: Illegal type String of argument of function plus:")
		})

		it("keeps different missing identifiers apart", () => {
			expect(signature("[Error] Unknown identifier `TraceIdd` in scope SELECT 1")).not.toBe(
				signature("[Error] Unknown identifier `Severity` in scope SELECT 1"),
			)
		})

		it("cuts the echoed query from the `[Error]` envelope", () => {
			expect(
				signature("[Error] Unknown identifier `TraceIdd` in scope SELECT TraceIdd FROM traces"),
			).toBe("[Error] Unknown identifier `TraceIdd`")
		})

		it("strips terminal colour codes", () => {
			expect(signature("\x1b[31mconnection refused\x1b[0m")).toBe("connection refused")
		})

		it("ends a filesystem root at a separator, so `/data.x` is a path and `/datasets` is not", () => {
			expect(signature("cannot open /data.quarantine-x1/store")).toBe(
				signature("cannot open /data/store"),
			)
			expect(signature("read /datasets/x failed")).toBe("read /datasets/x failed")
		})

		it("replaces `~/` paths and adjacent paths, but not a `~` before a number", () => {
			expect(signature("open ~/.maple/data failed")).toBe("open PATH failed")
			expect(signature("copy /tmp/a /var/b")).toBe("copy PATH PATH")
			expect(signature("retry in ~5 min")).toBe("retry in ~# min")
		})

		it("keeps a snake_case name with no digit or capital", () => {
			expect(signature("unknown key top_operations")).toBe("unknown key top_operations")
		})

		it("keeps a 4xx and 500 exact and folds every other 5xx into one class", () => {
			const returned = (status: number) => signature(`upstream returned ${status}`)

			expect(new Set([returned(401), returned(404), returned(500)]).size).toBe(3)
			expect(returned(502)).toBe("upstream returned 5xx")
			expect(returned(520)).toBe(returned(502))
			expect(returned(524)).toBe(returned(502))
			expect(signature("status: 429 too many")).toBe("status: 429 too many")
			expect(signature("HTTP 503 from gateway")).toBe("HTTP 5xx from gateway")
		})

		it("keeps the status of an HttpClient response error and of `statusCode: N`", () => {
			const response = (status: number) =>
				signature(`StatusCode error (${status} GET https://api.acme.dev/users)`)

			expect(response(404)).toBe("StatusCode error (404 GET /users)")
			expect(response(429)).not.toBe(response(404))
			expect(response(530)).toBe("StatusCode error (5xx GET /users)")
			expect(response(502)).toBe(response(530))
			expect(signature("statusCode: 401")).not.toBe(signature("statusCode: 503"))
			expect(signature("status=404")).toBe("status=404")
		})

		it("replaces filesystem-rooted paths with PATH", () => {
			expect(signature("ENOENT: no such file or directory, open '/tmp/maple-a81f/wal.log'")).toBe(
				"ENOENT: no such file or directory, open 'PATH'",
			)
			expect(signature("socket /var/run/maple/abc.sock closed")).toBe(
				signature("socket /var/run/maple/xyz.sock closed"),
			)
		})

		it("keeps route paths, including ones that contain a filesystem root name", () => {
			expect(signature("Transport error (POST /api/data/export)")).toBe(
				"Transport error (POST /api/data/export)",
			)
			expect(signature("Transport error (POST /api/query-engine/service-overview)")).not.toBe(
				signature("Transport error (POST /api/query-engine/service-map)"),
			)
		})

		it("keeps different quoted table names apart", () => {
			expect(signature("Table 'checkout_events' doesn't exist")).not.toBe(
				signature("Table 'planetscale_events' doesn't exist"),
			)
		})

		it("replaces prefixed ids and ULIDs with ID", () => {
			expect(signature("no billing customer for org_2NnAbCdEfGhIjKlM")).toBe(
				"no billing customer for ID",
			)
			expect(signature("subscription cus_QwErTyUiOpAsDf lapsed")).toBe(
				signature("subscription cus_ZxCvBnMlKjHgFd lapsed"),
			)
			expect(signature("run 01HZY3K4W7Q9N2B6C8D0E5F1GA failed")).toBe("run ID failed")
		})

		it("redacts UUIDs, dashes included, inside a JSON value", () => {
			const json = (id: string) => JSON.stringify({ error: "not_found", id })

			expect(signature(json("550e8400-e29b-41d4-a716-446655440000"))).toBe(
				signature(json("9b2f1c3e-0d4a-4f6b-8c7e-1a2b3c4d5e6f")),
			)
			expect(signature(json("550e8400-e29b-41d4-a716-446655440000"))).toBe('error="not_found"|id="#"')
		})

		it("strips URL origins and emails from a JSON value", () => {
			const json = (url: string, user: string) => JSON.stringify({ error: "fetch_failed", url, user })

			expect(signature(json("https://a.acme.dev/favicon.ico", "ann@acme.dev"))).toBe(
				'error="fetch_failed"|url="#"|user="EMAIL"',
			)
			expect(signature(json("https://b.other.io/favicon.ico", "bo@other.io"))).toBe(
				signature(json("https://a.acme.dev/favicon.ico", "ann@acme.dev")),
			)
		})
	})
})

describe("grouping residuals from a production replay", () => {
	const inputs = (exceptionType: string, exceptionStacktrace: string, statusMessage: string) =>
		computeFingerprintInputs({ exceptionType, exceptionStacktrace, statusMessage })
	const signature = (statusMessage: string) => inputs("", "", statusMessage).msgSignature
	const frames = (...lines: ReadonlyArray<string>) =>
		inputs("GatewayError", Arr.join(["GatewayError: boom", ...lines], "\n"), "").fpFrames

	it("folds a path held in a JSON value, so scanner probes are one issue", () => {
		const probe = (url: string) => signature(JSON.stringify({ _tag: "NoSubdomainInUrlParams", url }))

		expect(probe("/.git/config")).toBe(probe("/supabase/config.toml"))
		expect(probe("https://x.acme.dev/.env")).toBe('_tag="NoSubdomainInUrlParams"|url="#"')
		expect(signature(JSON.stringify({ error: "not_found", path: "/a" }))).not.toBe(
			signature(JSON.stringify({ error: "forbidden", path: "/a" })),
		)
	})

	it("keeps a long code in a JSON value, which names the failure", () => {
		expect(signature(JSON.stringify({ code: "ERR_UNSUPPORTED_PAYMENT_METHOD_TYPE" }))).toBe(
			'code="ERR_UNSUPPORTED_PAYMENT_METHOD_TYPE"',
		)
	})

	it("folds a route-not-found path the scan cut before its closing parenthesis", () => {
		const longProbe = `RouteNotFound (GET /${Str.repeat(300)("$%7B")})`

		expect(signature(longProbe)).toBe("RouteNotFound (GET PATH)")
	})

	it("folds Effect 4's `GET /x not found` wording, and only at the start of the message", () => {
		expect(signature("GET /v2/.env not found")).toBe(signature("GET /wp-login.php not found"))
		expect(signature("GET /v2/.env not found")).toBe("GET PATH not found")
		expect(signature("lookup failed: GET /api/users not found")).not.toBe(
			signature("lookup failed: GET /api/teams not found"),
		)
	})

	it("redacts a masked secret however short", () => {
		const denied = (key: string) =>
			signature(`Permission denied. The provided key '${key}' does not have the required permissions`)

		expect(denied("rk_live_...DtrK")).toBe(denied("rk_test_...U9o3"))
		expect(signature('token "sk-****abcd" revoked')).toBe('token "#" revoked')
		expect(signature("No such table: 'users'")).not.toBe(signature("No such table: 'orders'"))
	})

	it("drops runtime-internal frames, which come and go with how a promise resumed", () => {
		const site = "    at storeFresh (/app/worker.js:1:200)"
		const caller = "    at storeForward (/app/worker.js:1:900)"

		expect(frames(site, "    at next (<anonymous>)", caller)).toBe(frames(site, caller))
		expect(
			frames(
				"    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
				"    at EventEmitter.emit (node:events:517:28)",
				"    at Array.forEach (native)",
				"    at run (native:7:39)",
				"    at op_fetch (ext:core/01_core.js:3:1)",
				site,
			),
		).toBe("    at storeFresh (/app/worker.js)")
	})

	it("keeps anonymous functions that have a real location", () => {
		expect(
			frames("    at <anonymous> (/app/worker.js:4:2)", "    at Object.<anonymous> (/app/main.js:9:1)"),
		).toBe("    at <anonymous> (/app/worker.js)\n    at Object.<anonymous> (/app/main.js)")
		expect(frames("    at nativeBridge (/app/bridge.js:1:1)")).toBe(
			"    at nativeBridge (/app/bridge.js)",
		)
	})

	it("collapses repeated frames so they do not use up the hashed frames", () => {
		const closure = "    at /app/index.js:1:4410"

		expect(
			frames(
				closure,
				"    at /app/index.js:1:9921",
				"    at getUserAttributes (/app/index.js:1:300)",
				"    at enrichEvent (/app/index.js:1:700)",
			),
		).toBe(
			"    at /app/index.js\n    at getUserAttributes (/app/index.js)\n    at enrichEvent (/app/index.js)",
		)
	})

	it("normalizes a bounded number of frames before collapsing repeats", () => {
		const recursion = Array.from(
			{ length: MAX_NORMALIZED_FRAMES + 5 },
			() => "    at walk (/app/tree.js:3:1)",
		)

		expect(frames(...recursion, "    at main (/app/main.js:1:1)")).toBe("    at walk (/app/tree.js)")
	})

	it("folds a single-case value, so each occurrence is not its own issue", () => {
		const d1 = (reference: string) =>
			signature(`Failed to execute statement: D1_ERROR: internal error; reference = ${reference}`)

		expect(d1("skqdd7q56j7h4ovn7obivsp1")).toBe(d1("m1p0v1bnpbu67m8u0hm8ldo0"))
		expect(d1("skqdd7q56j7h4ovn7obivsp1")).toBe(
			"Failed to execute statement: D#_ERROR: internal error; reference = #",
		)
		expect(signature("No configuration for team 39E3Q3IEJ6")).toBe(
			signature("No configuration for team V3KA9MAW2H"),
		)
	})

	it("keeps names that interleave letters and digits", () => {
		const undefinedName = (name: string) => signature(`${name} is not defined`)

		expect(undefinedName("Float32x4Array")).not.toBe(undefinedName("Int32Array2D"))
		expect(undefinedName("feedbackHandler2")).not.toBe(undefinedName("feedbackHandler3x"))
		expect(undefinedName("utf8mb4_unicode_520_ci")).not.toBe(undefinedName("utf8mb4_0900_ai_ci"))
		expect(undefinedName("v1beta2client")).toBe("v#beta#client is not defined")
		expect(signature("web2#build: command exited (1)")).toBe("web##build: command exited (#)")
	})

	it("reads a hex literal the same whatever its digits", () => {
		const selector = (value: string) => signature(`Function selector ${value} does not match value()`)

		expect(selector("0x722713f7")).toBe(selector("0x18160ddd"))
	})
})

describe("fingerprint v5", () => {
	const key = (args: Parameters<typeof computeFingerprintInputs>[0]) =>
		Arr.join(computeFingerprintInputs(args).hashInputs, "\u0000")
	const error = (exceptionStacktrace: string, statusMessage = "boom") =>
		key({ exceptionType: "Error", exceptionStacktrace, statusMessage })

	describe("minified function names", () => {
		it("groups one throw site across builds that rename it", () => {
			const build = (name: string) =>
				`    at ${name} (/app/dist/entry.js:1512:14367)\n    at async Object.evaluate (/app/dist/entry.js:9:1)`
			expect(error(build("JB"))).toBe(error(build("x3")))
			expect(error(build("i.f.j"))).toBe(error(build("QV")))
		})

		it("groups a method whose receiver was renamed", () => {
			const build = (receiver: string) =>
				`    at ${receiver}.handleRequest (/app/dist/worker.js:9:1)\n    at async ${receiver}.fetch (/app/dist/worker.js:1:1)`
			expect(error(build("Kt"))).toBe(error(build("e.t")))
			expect(error("e.render@https://app.dev/assets/nav.js:7:67883")).toBe(
				error("Qz.render@https://app.dev/assets/nav.js:7:67883"),
			)
			expect(error(build("Kt"))).not.toBe(
				error(
					"    at Kt.handleQueue (/app/dist/worker.js:9:1)\n    at async Kt.fetch (/app/dist/worker.js:1:1)",
				),
			)
		})

		it("keeps a frame that is only a short file name", () => {
			expect(error("    at a.js:1:2")).not.toBe(error("    at b.js:2:3"))
		})

		it("groups Firefox's composite names for nested anonymous functions", () => {
			const build = (name: string) => `${name}@https://app.dev/assets/nav.js:7:67883`
			expect(error(build("Bx</o<"))).toBe(error(build("Gu</<")))
			expect(error(build("t"))).toBe(error(build("Ux")))
		})

		it("keeps real function names, which tell two throw sites in one file apart", () => {
			const at = (name: string) => `    at ${name} (/app/src/orders.ts:1:1)`
			expect(error(at("saveOrder"))).not.toBe(error(at("loadOrder")))
			expect(error(at("run"))).not.toBe(error(at("map")))
			expect(error(at("Effect.fn"))).not.toBe(error(at("Effect.gen")))
			expect(error("saveOrder/<@https://app.dev/a.js:1:2")).not.toBe(
				error("loadOrder/<@https://app.dev/a.js:1:2"),
			)
		})
	})

	describe("values in an echoed URL path", () => {
		const status = (path: string) => error("", `StatusCode error (503 GET https://api.dev${path})`)

		it("folds ids, package names and dotted product ids", () => {
			expect(status("/v3/applications/com.acme.reader/subscriptions/acme.pro.annual")).toBe(
				status("/v3/applications/app.whipp/subscriptions/planner5d.yearly.2"),
			)
			expect(status("/v2/organizations/28913/proxy/PZN8GVZLF8/v1/apps")).toBe(
				status("/v2/organizations/3562/proxy/569VQ2VCM3/v1/apps"),
			)
		})

		it("keeps route names that carry a version digit or a file extension", () => {
			expect(status("/v1/oauth2/token")).not.toBe(status("/v1/saml2/token"))
			expect(status("/purchases/subscriptionsv2/tokens")).not.toBe(
				status("/purchases/productsv2/tokens"),
			)
			expect(status("/static/index.js")).not.toBe(status("/static/vendor.js"))
			expect(status("/assets/app.min.js")).not.toBe(status("/assets/vendor.min.js"))
			expect(status("/auth/2fa/verify")).not.toBe(status("/auth/3ds/verify"))
			expect(status("/v1beta1/models")).not.toBe(status("/v1alpha1/models"))
			expect(status("/keys/sha256/verify")).not.toBe(status("/keys/x509/verify"))
			expect(status("/assets/jquery-3.7.1.min.js")).not.toBe(status("/assets/bootstrap-5.3.0.min.js"))
			expect(status("/assets/jquery-3.7.1.min.js")).toBe(status("/assets/jquery-3.8.0.min.js"))
		})

		it("keeps the service in an RPC path", () => {
			expect(status("/acme.orders.v1.OrderService/Create")).not.toBe(
				status("/acme.billing.v1.InvoiceService/Create"),
			)
			expect(status("/twirp/acme.Orders/Create")).not.toBe(status("/twirp/acme.Invoices/Create"))
			expect(status("/acme.orders.v1beta1.OrderService/Create")).not.toBe(
				status("/acme.billing.v1beta1.InvoiceService/Create"),
			)
		})

		it("folds a host or an offer id that sits in the path", () => {
			expect(status("/sites/shop.acme.com/pages")).toBe(status("/sites/blog.example.org/pages"))
			expect(status("/plans/monthly/offers/7d-trial")).toBe(status("/plans/monthly/offers/14-day-free"))
		})

		it("keeps two endpoints of one API apart", () => {
			expect(status("/v2/organizations/1/query")).not.toBe(status("/v2/organizations/1/events"))
		})
	})

	it("reads a Go error library's `pkg.Func (file.go:N)` lines as frames", () => {
		const stack = (line: number) =>
			`github.com/acme/api/server/mysql.(*Store).Insert (software.go:${line})\nmain.run (cron.go:206)`
		const inputs = computeFingerprintInputs({
			exceptionType: "*errors.errorString",
			exceptionStacktrace: stack(3541),
			statusMessage: "context deadline exceeded",
		})
		expect(inputs.topFrame).toBe("github.com/acme/api/server/mysql.(*Store).Insert (software.go)")
		expect(inputs.fpFrames).toBe(
			computeFingerprintInputs({
				exceptionType: "*errors.errorString",
				exceptionStacktrace: stack(3550),
				statusMessage: "context deadline exceeded",
			}).fpFrames,
		)
	})

	it("re-keys an error whose message came from its exception event from a hash with no message", () => {
		const inputs = computeFingerprintInputs({
			exceptionType: "Error",
			exceptionStacktrace: "    at deliver (/app/src/notify.ts:1:1)",
			statusMessage: "delivery rejected: telegram credentials unavailable",
			messageFromEvent: true,
		})
		expect(inputs.hashInputs[2]).toBe("delivery rejected: telegram credentials unavailable")
		expect(inputs.previousHashInputs[2]).toBe("")
	})

	describe("an error with no type, message or stack", () => {
		const bare = (kind: string, name: string) =>
			computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "",
				statusMessage: "",
				span: { kind, name },
			})

		it("is keyed and labelled by its span", () => {
			const queue = bare("Server", "POST /queue/run")
			expect(queue.label).toBe("POST /queue/run (no exception)")
			expect(queue.hashInputs).not.toEqual(bare("Server", "ssh.tunnel.open").hashInputs)
			expect(queue.hashInputs).not.toEqual(bare("Client", "POST /queue/run").hashInputs)
		})

		it("folds the ids in a span name", () => {
			expect(bare("Server", "GET /users/18082/profile").hashInputs).toEqual(
				bare("Server", "GET /users/45098/profile").hashInputs,
			)
		})

		it("has no previous hash: the one every such error shared was a bucket, not an issue", () => {
			const queue = bare("Server", "POST /queue/run")
			expect(queue.previousHashInputs).toEqual(queue.hashInputs)
		})

		it("is keyed by its span when a status code is all the type says", () => {
			const status = (type: string, name: string) =>
				computeFingerprintInputs({
					exceptionType: type,
					exceptionStacktrace: "",
					statusMessage: "",
					span: { kind: "Server", name },
				})
			expect(status("500", "GET /orders").label).toBe("GET /orders (500)")
			expect(status("500", "GET /orders").hashInputs).not.toEqual(
				status("500", "GET /users").hashInputs,
			)
			expect(status("500", "GET /orders").hashInputs).not.toEqual(
				status("503", "GET /orders").hashInputs,
			)
			expect(status("_OTHER", "GET /orders").hashInputs).not.toEqual(
				status("_OTHER", "GET /users").hashInputs,
			)
		})

		it("leaves a named error type to key itself", () => {
			const typed = (name: string) =>
				computeFingerprintInputs({
					exceptionType: "ConnectionError",
					exceptionStacktrace: "",
					statusMessage: "",
					span: { kind: "Client", name },
				})
			expect(typed("GET /a").hashInputs).toEqual(typed("GET /b").hashInputs)
			expect(typed("GET /a").label).toBe("ConnectionError")
		})

		it("stays Unknown Error when the span has no name either", () => {
			expect(bare("Server", "").label).toBe("Unknown Error")
		})

		it("leaves an error that has a message alone", () => {
			const withSpan = computeFingerprintInputs({
				exceptionType: "",
				exceptionStacktrace: "",
				statusMessage: "upstream closed",
				span: { kind: "Server", name: "POST /queue/run" },
			})
			expect(withSpan.msgSignature).toBe("upstream closed")
			expect(withSpan.label).toBe("upstream closed")
		})
	})
})
