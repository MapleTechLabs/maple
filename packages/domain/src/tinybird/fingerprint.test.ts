import { describe, expect, it } from "vitest"
import {
	chPattern,
	chRedactChain,
	computeFingerprintInputs,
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
	MSG_SCAN_CHARS,
	MSG_SIGNATURE_CHARS,
	NAMESPACED_TYPE_MAX_FRAMES,
	SCHEMA_PATH_LINE_PATTERN,
	SPAN_NAME_FRAME_PATTERN,
} from "./fingerprint"
import { ERROR_EVENTS_MV_SQL } from "./materializations"
import { Array as Arr, Option, String as Str } from "effect"

describe("maple.fingerprint override", () => {
	it("reads the span's key when the event's is absent, empty or blank after trimming", () => {
		expect(resolveCustomFingerprint(undefined, "span")).toBe("span")
		expect(resolveCustomFingerprint("", "span")).toBe("span")
		expect(resolveCustomFingerprint(" \t\n\r ", "span")).toBe("span")
		expect(resolveCustomFingerprint(" \t ", undefined)).toBeUndefined()
	})
})

describe("error fingerprint normalization", () => {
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
})

describe("fingerprint v3", () => {
	const key = (exceptionType: string, exceptionStacktrace: string, statusMessage: string) => {
		const inputs = computeFingerprintInputs({ exceptionType, exceptionStacktrace, statusMessage })
		return `${inputs.fpFrames}\u0000${inputs.msgSignature}`
	}
	const stack = (...frames: ReadonlyArray<string>) => Arr.join(["Error: boom", ...frames], "\n")

	describe("frames", () => {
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

	it("folds a path held in a JSON value, so scanner probes are one issue", () => {
		const probe = (url: string) => signature(JSON.stringify({ _tag: "NoSubdomainInUrlParams", url }))

		expect(probe("/.git/config")).toBe(probe("/supabase/config.toml"))
		expect(probe("https://x.acme.dev/.env")).toBe('_tag="NoSubdomainInUrlParams"|url="#"')
		expect(signature(JSON.stringify({ error: "not_found", path: "/a" }))).not.toBe(
			signature(JSON.stringify({ error: "forbidden", path: "/a" })),
		)
	})

	it("redacts a masked secret however short", () => {
		const denied = (key: string) =>
			signature(`Permission denied. The provided key '${key}' does not have the required permissions`)

		expect(denied("rk_live_...DtrK")).toBe(denied("rk_test_...U9o3"))
		expect(signature('token "sk-****abcd" revoked')).toBe('token "#" revoked')
		expect(signature("No such table: 'users'")).not.toBe(signature("No such table: 'orders'"))
	})
})

describe("fingerprint v5", () => {
	const key = (args: Parameters<typeof computeFingerprintInputs>[0]) =>
		Arr.join(computeFingerprintInputs(args).hashInputs, "\u0000")
	const error = (exceptionStacktrace: string, statusMessage = "boom") =>
		key({ exceptionType: "Error", exceptionStacktrace, statusMessage })

	describe("values in an echoed URL path", () => {
		const status = (path: string) => error("", `StatusCode error (503 GET https://api.dev${path})`)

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
	})
})
