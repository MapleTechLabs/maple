// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// Differential fuzz of the error fingerprint: random spans go through the real
// error_events views, and every hash, top frame and label must equal what the
// TS mirror derives. The mirror is what every fingerprint unit test exercises, so
// a divergence here means those tests describe a warehouse that does not exist.
//
// Replay a failure with FINGERPRINT_FUZZ_SEED=<seed from the failure message>.

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import {
	computeFingerprintInputs,
	CUSTOM_FINGERPRINT_ATTRIBUTE,
	resolveCustomFingerprint,
} from "@maple/domain/tinybird/fingerprint"
import { migrations } from "@maple/domain/clickhouse"
import { DateTime, Schema, Array as Arr, Option, Predicate, String as Str } from "effect"
import * as Gen from "@maple/oracle/gen"
import { msToDate } from "@maple/backend-platform/time"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"
import { OrgId } from "@maple/primitives"

const database = uniqueDatabase("maple_error_fingerprint_fuzz_e2e")
const ORG_ID = OrgId.make("org_error_fingerprint_fuzz")
const SERVICE = "api"
const RUNS = 2000
const SEED = Number(process.env.FINGERPRINT_FUZZ_SEED || DateTime.nowUnsafe().epochMilliseconds % 2 ** 31)

/** Now-relative: the tables enforce a TTL at insert time. */
const SEED_TS = Str.slice(
	0,
	19,
)(Str.replace("T", " ")(msToDate(DateTime.nowUnsafe().epochMilliseconds - 60 * 60 * 1000).toISOString()))

const chars = (alphabet: string, minLength: number, maxLength: number) =>
	Gen.text({ unit: Gen.pick(Array.from(alphabet)), minLength, maxLength })
const word = chars("abcdefghijklmnopqrstuvwxyz_", 1, 12)
const hostile = Gen.oneOf(Gen.unicodeText(30), Gen.binaryText(20), Gen.text({ maxLength: 30 }))

const frameLine = Gen.oneOf(
	Gen.map(
		Gen.all([word, word, Gen.int(0, 9999), Gen.int(0, 999)]),
		([fn, file, line, col]) => `    at ${fn} (/app/src/${file}.ts:${line}:${col})`,
	),
	Gen.map(
		Gen.all([word, chars("abcdefghij0123456789-", 1, 12), chars("AbCd1234_-", 8, 8), Gen.int(0, 99)]),
		([fn, host, hash, line]) =>
			`    at ${fn} (https://${host}.dev/assets/index-${hash}.js:${line}:${line})`,
	),
	Gen.map(
		Gen.all([word, word, Gen.int(0, 999)]),
		([fn, file, line]) => `  File "/app/${file}.py", line ${line}, in ${fn}`,
	),
	Gen.map(
		Gen.all([word, word, Gen.int(0, 999)]),
		([fn, file, line]) => `${fn}@https://x.dev/${file}.js:${line}:1`,
	),
	Gen.map(
		Gen.all([word, Gen.int(0, 999), chars("0123456789abcdef", 1, 6)]),
		([file, line, pc]) => `\t/app/${file}.go:${line} +0x${pc}`,
	),
	// Minified names, alone, chained and behind `async`/`new`, and their near misses.
	Gen.map(
		Gen.all([Gen.pick(["", "async ", "new "]), chars("abXY3$_.", 1, 5), word, Gen.int(0, 999)]),
		([prefix, fn, file, line]) => `    at ${prefix}${fn} (/app/dist/${file}.js:${line}:1)`,
	),
	Gen.map(
		Gen.all([chars("abXY3$</.", 1, 6), word, Gen.int(0, 999)]),
		([fn, file, line]) => `${fn}@https://x.dev/${file}.js:${line}:1`,
	),
	// A minified receiver before a real method, as V8 and as Firefox print it.
	Gen.map(
		Gen.all([chars("abXY3$", 1, 3), word, word, Gen.int(0, 999)]),
		([receiver, fn, file, line]) => `    at ${receiver}.${fn} (/app/dist/${file}.js:${line}:1)`,
	),
	Gen.map(
		Gen.all([chars("abXY3$</.", 1, 4), word, word, Gen.int(0, 999)]),
		([receiver, fn, file, line]) => `${receiver}.${fn}@https://x.dev/${file}.js:${line}:1`,
	),
	// A Go error library's own stack: `pkg.Func (file.go:N)`, flush left, CRLF or not.
	Gen.map(
		Gen.all([word, word, word, Gen.int(0, 999), Gen.pick(["", "\r"])]),
		([pkg, fn, file, line, end]) => `github.com/acme/${pkg}.(*Store).${fn} (${file}.go:${line})${end}`,
	),
	// Dependency and stdlib frames, which the hash skips when the stack has its own.
	Gen.map(
		Gen.all([word, word, Gen.int(0, 999)]),
		([fn, file, line]) => `    at ${fn} (/app/node_modules/${file}/index.js:${line}:1)`,
	),
	Gen.map(
		Gen.all([word, word, Gen.int(0, 999)]),
		([fn, file, line]) =>
			`  File "/usr/local/lib/python3.11/site-packages/${file}/core.py", line ${line}, in ${fn}`,
	),
	Gen.map(
		Gen.all([word, word, Gen.int(0, 999)]),
		([fn, file, line]) => `\tat java.util.${file}.${fn}(${file}.java:${line})`,
	),
	Gen.map(
		Gen.all([Gen.int(0, 30), word, chars("0123456789abcdef", 9, 12)]),
		([i, binary, address]) => `${i}   ${binary}   0x${address}   +0x1d0`,
	),
	Gen.pick([
		"    at http.client POST",
		"    at foo (/app/a.ts:1:2) (definition)",
		'    at [2]["params"]',
		"    at async Promise.all (index 3)",
		"    at file:///bundle/worker.js:1:2345",
		"    at a.js:1:2",
		"    at async b3.mjs:4:5",
		'{"user":"a@b.io","attempt":0}',
		"params: 1, abc, 2026-10-01",
		"Traceback (most recent call last):",
		// Runtime-internal frames are dropped; an anonymous one with a location is kept.
		"    at next (<anonymous>)",
		"    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
		"    at Array.forEach (native)",
		"    at run (native:7:39)",
		"    at op_fetch (ext:core/01_core.js:3:1)",
		"    at <anonymous> (/app/x.js:4:2)",
		// These two normalize alike, so drawing both side by side exercises the collapse.
		"    at /app/index.js:1:4410",
		"    at /app/index.js:1:9921",
	]),
	hostile,
)

const messagePart = Gen.oneOf(
	word,
	hostile,
	Gen.uuid,
	chars("0123456789abcdefABCDEF", 6, 40),
	// Single-case values that interleave letters and digits, and their near-miss names.
	chars("0123456789abcdefghijklmnopqrstuvwxyz", 8, 30),
	chars("0123456789ABCDEFGHJKMNPQRSTVWXYZ", 8, 14),
	Gen.map(Gen.integer, String),
	// Path segments around every edge of the value rules: digit runs, dots, capitals.
	Gen.map(
		Gen.array(chars("ab19.-_ZV~%", 1, 9), { minLength: 1, maxLength: 5 }),
		(segments) => `/${Arr.join(segments, "/")}`,
	),
	Gen.pick([
		"/acme.orders.v1.OrderService/Create",
		"/assets/app.min.js",
		"/assets/jquery-3.7.1.min.js",
		"/acme.orders.v1beta1.OrderService/Create /a1b2/c3d4/9zzzz/8yyyy",
		"/v1beta1/models",
		"/auth/2fa/verify",
		"/offers/7d-trial/x.y",
		"</h264>",
		"/a⸱js/x.y.z",
		"RouteNotFound (GET /.env)",
		"RouteNotFound (POST /a/b?x=1) extra",
		"RouteNotFound (GET /$%7B$%7Bj:-n%7D",
		"GET /v2/.env not found",
		"denied key 'rk_live_...DtrK'",
		'token "sk-****abcd" revoked',
		"Cannot GET /wp-login.php",
		"Cannot GET /x\nDatabaseTimeout",
		"Route GET:/x not found",
		'No route found for "GET https://x.dev/y"',
		"StatusCode error (404 GET https://host.dev/f956aa438ac39eff/codex~maple-in-process)",
		"StatusCode error (503 GET https://api.dev/v3/applications/com.acme.app/subscriptions/a.b.c/x)",
		"/v2/organizations/28913/proxy/PZN8GVZLF8/v1/apps",
		"/oauth2/token",
		"/static/index.js",
		"/a.b/c.d/e",
		"/x1y2/..",
		"/é.b.c/9z",
		"3/4",
		"/v1/user/@handle42",
		"rejected key tok_prod_9fQz2LmXc7RtV4bNw8Yh",
		"internal error; reference = skqdd7q56j7h4ovn7obivsp1",
		"web2#build exited",
		"utf8mb4_unicode_520_ci",
		"a#b1c2d3e4f5",
		"HTTP 503",
		"returned 418",
		"/Users/bob/.maple/store",
		"~/x",
		"'/tmp/a.log'",
		"org_2NnAbCdEfGhIjKlM",
		"01HZY3K4W7Q9N2B6C8D0E5F1GA",
		"\x1b[31mred\x1b[0m",
		"DB::Exception: Unknown identifier `x` in scope SELECT 1",
		"a@b.co",
		"https://x.y/z?q=1",
		"⟦",
		"⟧",
		"§404",
		"\u2028",
		"😀",
	]),
)

/** JSON values that stress the raw re-serialization: escapes, big and exotic numbers, nesting. */
const jsonValue = Gen.recursive<unknown>(hostile, 4, (child) =>
	Gen.oneOf(
		hostile,
		Gen.pick(["\u2028\u2029", "\u000f\\u000f\\\u001f", "\u0001\t/", "é😀", 'a\\b"c']),
		Gen.pick(["https://x.dev/.git/config", "/a/b c", "a/b", "/Users/bob/x?q=1"]),
		Gen.integer,
		Gen.finite,
		Gen.boolean,
		Gen.Constant(null),
		Gen.array(child, { maxLength: 3 }),
		// Nested keys are re-escaped too: control characters and line separators included.
		Gen.dictionary(Gen.oneOf(word, hostile, Gen.pick(["k\u2028", "\u000f", "a\\b"])), child, {
			maxKeys: 3,
		}),
	),
)
const jsonMessage = Gen.oneOf(
	Gen.map(
		Gen.dictionary(
			Gen.oneOf(word, hostile, Gen.pick(["title", "message", "error", "_tag", "name", "type", "1"])),
			jsonValue,
			{
				minKeys: 1,
				maxKeys: 6,
			},
		),
		(object) => JSON.stringify(object, null, 0),
	),
	// Shapes JSON.stringify never emits: duplicate keys, raw big integers, exponent floats, spacing.
	Gen.map(
		Gen.array(
			Gen.all([
				Gen.pick(['"title"', '"a"', '"1"', '"b"']),
				Gen.pick([
					'"x"',
					"1e21",
					"1.5E+300",
					"-0.0",
					"18446744073709551615",
					"18446744073709551616",
					'{ "b" : 1 , "1" : 2 }',
					"[ 1 , 2 ]",
					'"\\u00e9\\/"',
					'"\\ud800"',
					"1e400",
				]),
			]),
			{ minLength: 1, maxLength: 4 },
		),
		(entries) =>
			`{ ${Arr.join(
				Arr.map(entries, ([k, v]) => `${k} : ${v}`),
				" , ",
			)} }`,
	),
)

/** A `maple.fingerprint` value: absent mostly, else padded, blank, or past the cap. */
const customKey = Gen.weighted(
	{ arbitrary: Gen.Constant(undefined), weight: 6 },
	{ arbitrary: Gen.oneOf(word, hostile), weight: 2 },
	{
		arbitrary: Gen.oneOf(
			Gen.map(word, (w) => ` \t${w}\n `),
			Gen.pick([
				"",
				" ",
				"\t\n\r",
				Str.repeat(250)("x"),
				Str.repeat(201)("😀"),
				`${Str.repeat(199)("é")}  z`,
			]),
		),
		weight: 1,
	},
)

const Case = Gen.map(
	Gen.all({
		type: Gen.oneOf(
			Gen.pick(["", "Error", "HttpServerError", "@acme/http/errors/Upstream", "500"]),
			hostile,
		),
		stack: Gen.map(Gen.array(frameLine, { maxLength: 14 }), (lines) => Arr.join(lines, "\n")),
		message: Gen.weighted(
			{
				arbitrary: Gen.map(Gen.array(messagePart, { maxLength: 40 }), (parts) =>
					Arr.join(parts, " "),
				),
				weight: 3,
			},
			{
				arbitrary: Gen.map(Gen.array(messagePart, { minLength: 30, maxLength: 120 }), (parts) =>
					Arr.join(parts, ""),
				),
				weight: 1,
			},
			{ arbitrary: jsonMessage, weight: 2 },
		),
		viaAttributes: Gen.boolean,
		// With an event, whether the span also carries the message as its status.
		statusFromEvent: Gen.boolean,
		eventKey: customKey,
		spanKey: customKey,
		span: Gen.all({
			kind: Gen.pick(["Server", "Client", "Internal", ""]),
			name: Gen.oneOf(
				Gen.pick(["", "GET /", "POST /queue/run", "GET /users/18082/profile", "ssh.tunnel.open"]),
				hostile,
			),
		}),
		// An error that names nothing: no message or stack, and no type beyond a status
		// code, so only its span is left. `Error` and `5000x` are the near misses.
		bare: Gen.weighted(
			{ arbitrary: Gen.Constant(undefined), weight: 5 },
			{ arbitrary: Gen.pick(["", "", "500", "_OTHER", "0", "Error", "5000x"]), weight: 1 },
		),
	}),
	(c) => (c.bare === undefined ? c : { ...c, type: c.bare, stack: "", message: "" }),
)
type Case = typeof Case extends Gen.Arbitrary<infer A> ? A : never

/** ClickHouse treats every input as UTF-8 bytes; a lone surrogate has no such encoding. */
const LONE_SURROGATE = /\p{Surrogate}/u
const wellFormed = (c: Case) =>
	Arr.every(
		[c.type, c.stack, c.message, c.eventKey ?? "", c.spanKey ?? "", c.span.name],
		(s) => !LONE_SURROGATE.test(s),
	)
const CASES = Gen.sample(Gen.filter(Case, wellFormed), { count: RUNS, seed: SEED })

/**
 * With an exception event the MV reads type and stack from it and the message from
 * StatusMessage, else from the event; without one, and with no StatusMessage, it falls
 * back to the `exception.*` span attributes. Every path feeds the same mirror inputs.
 */
const messageFromEvent = (c: Case) => !c.viaAttributes && c.statusFromEvent
const withKey = (attributes: Record<string, string>, key: string | undefined) =>
	key === undefined ? attributes : { ...attributes, [CUSTOM_FINGERPRINT_ATTRIBUTE]: key }

const traceRow = (c: Case, spanId: string) => {
	const exception = {
		"exception.type": c.type,
		"exception.message": c.message,
		"exception.stacktrace": c.stack,
	}
	return JSON.stringify({
		OrgId: ORG_ID,
		Timestamp: SEED_TS,
		TraceId: `trace-${spanId}`,
		SpanId: spanId,
		ParentSpanId: "",
		SpanName: c.span.name,
		SpanKind: c.span.kind,
		ServiceName: SERVICE,
		Duration: 1_000_000,
		StatusCode: "Error",
		StatusMessage: c.viaAttributes || messageFromEvent(c) ? "" : c.message,
		SpanAttributes: withKey(c.viaAttributes ? exception : {}, c.spanKey),
		ResourceAttributes: {},
		EventsTimestamp: c.viaAttributes ? [] : [SEED_TS],
		EventsName: c.viaAttributes ? [] : ["exception"],
		EventsAttributes: c.viaAttributes ? [] : [withKey(exception, c.eventKey)],
	})
}

const mirrorRow = (c: Case, spanId: string) => {
	// The view reads the event's key first, then the span's; a blank value counts as unset.
	const customFingerprint = resolveCustomFingerprint(c.viaAttributes ? undefined : c.eventKey, c.spanKey)
	const inputs = computeFingerprintInputs({
		exceptionType: c.type,
		exceptionStacktrace: c.stack,
		statusMessage: c.message,
		messageFromEvent: messageFromEvent(c),
		span: c.span,
		...Option.match(Option.fromUndefinedOr(customFingerprint), {
			onNone: () => undefined,
			onSome: (customFingerprint) => ({ customFingerprint }),
		}),
	})
	return JSON.stringify({
		SpanId: spanId,
		TopFrame: inputs.topFrame,
		Signature: inputs.msgSignature,
		Label: inputs.label,
		HashInputs: inputs.hashInputs,
		PreviousHashInputs: inputs.previousHashInputs,
	})
}

const Mismatch = Schema.Struct({
	SpanId: Schema.String,
	TopFrame: Schema.String,
	MirrorTopFrame: Schema.String,
	ErrorLabel: Schema.String,
	MirrorLabel: Schema.String,
	HashMatches: Schema.Boolean,
	Signature: Schema.String,
})
const decodeMismatch = Schema.decodeUnknownSync(Schema.fromJsonString(Mismatch))

describe.skipIf(!clickhouseE2eEnabled)("error fingerprint differential fuzz (ClickHouse e2e)", () => {
	let materialized = 0
	let mismatches: ReadonlyArray<typeof Mismatch.Type> = []
	let strayLineage = -1
	let wrongPrevious = -1
	let missingLineage = -1
	let rekeyed = 0
	let unrealLineage = -1

	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE IF NOT EXISTS ${database}`)
		await applyRealMigrations(database)
		await clickhouseExec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, StatusMessage, SpanAttributes, ResourceAttributes, EventsTimestamp, EventsName, EventsAttributes) FORMAT JSONEachRow\n${Arr.join(
				Arr.map(CASES, (c, i) => traceRow(c, `case-${i}`)),
				"\n",
			)}`,
			database,
		)
		await clickhouseExec(
			"CREATE TABLE fingerprint_mirror (SpanId String, TopFrame String, Signature String, Label String, HashInputs Array(String), PreviousHashInputs Array(String)) ENGINE = Memory",
			database,
		)
		await clickhouseExec(
			`INSERT INTO fingerprint_mirror FORMAT JSONEachRow\n${Arr.join(
				Arr.map(CASES, (c, i) => mirrorRow(c, `case-${i}`)),
				"\n",
			)}`,
			database,
		)
		materialized = Number(
			Str.trim(
				await clickhouseExec(`SELECT count() FROM error_events WHERE OrgId = '${ORG_ID}'`, database),
			),
		)
		const body = await clickhouseExec(
			`SELECT e.SpanId AS SpanId, e.TopFrame AS TopFrame, m.TopFrame AS MirrorTopFrame,
			        e.ErrorLabel AS ErrorLabel, m.Label AS MirrorLabel, m.Signature AS Signature,
			        toBool(e.FingerprintHash = if(
			          length(m.HashInputs) = 2,
			          cityHash64('${ORG_ID}', '${SERVICE}', m.HashInputs[1], m.HashInputs[2]),
			          cityHash64('${ORG_ID}', '${SERVICE}', m.HashInputs[1], m.HashInputs[2], m.HashInputs[3], m.HashInputs[4])
			        )) AS HashMatches
			 FROM error_events AS e INNER JOIN fingerprint_mirror AS m ON e.SpanId = m.SpanId
			 WHERE e.OrgId = '${ORG_ID}' AND (NOT HashMatches OR e.TopFrame != m.TopFrame OR e.ErrorLabel != m.Label)
			 FORMAT JSONEachRow`,
			database,
		)
		mismatches = Arr.map(
			Arr.filter(Str.split("\n")(body), (line) => Str.trim(line).length > 0),
			(line) => decodeMismatch(line),
		)
		// The lineage view must pair each re-keyed hash with the previous hash the mirror derives.
		const hashOf = (column: string) => `if(
			length(m.${column}) = 2,
			cityHash64('${ORG_ID}', '${SERVICE}', m.${column}[1], m.${column}[2]),
			cityHash64('${ORG_ID}', '${SERVICE}', m.${column}[1], m.${column}[2], m.${column}[3], m.${column}[4])
		)`
		wrongPrevious = Number(
			Str.trim(
				await clickhouseExec(
					`SELECT count() FROM error_events AS e INNER JOIN fingerprint_mirror AS m ON e.SpanId = m.SpanId
					 WHERE e.OrgId = '${ORG_ID}' AND e.PreviousFingerprintHash != ${hashOf("PreviousHashInputs")}`,
					database,
				),
			),
		)
		const expected = `SELECT DISTINCT ${hashOf("HashInputs")} AS FingerprintHash, ${hashOf("PreviousHashInputs")} AS PreviousFingerprintHash
			FROM fingerprint_mirror AS m WHERE FingerprintHash != PreviousFingerprintHash`
		const actual = `SELECT DISTINCT FingerprintHash, PreviousFingerprintHash FROM error_fingerprint_lineage WHERE OrgId = '${ORG_ID}'`
		strayLineage = Number(
			Str.trim(await clickhouseExec(`SELECT count() FROM (${actual} EXCEPT ${expected})`, database)),
		)
		missingLineage = Number(
			Str.trim(
				await clickhouseExec(
					`SELECT count() FROM (SELECT DISTINCT FingerprintHash FROM (${expected}) EXCEPT SELECT DISTINCT FingerprintHash FROM (${actual}))`,
					database,
				),
			),
		)
		rekeyed = Number(Str.trim(await clickhouseExec(`SELECT count() FROM (${expected})`, database)))
		// The mirror's previous hash is this version's code too. Migration 0061 is the view
		// that wrote the previous version's hashes: evaluate its frozen SELECT on the same spans.
		const previousView = Option.getOrUndefined(
			Option.flatMap(
				Arr.findFirst(migrations, (migration) => migration.version === 61),
				(migration) =>
					Arr.findFirst(
						Arr.filter(migration.statements, Predicate.isString),
						Str.startsWith("CREATE MATERIALIZED VIEW IF NOT EXISTS error_events_mv "),
					),
			),
		)
		assert.isDefined(previousView)
		const selectAt = Str.indexOf(" AS\n")(previousView)
		assert(Option.isSome(selectAt))
		const real = `SELECT DISTINCT e.FingerprintHash AS FingerprintHash, p.FingerprintHash AS PreviousFingerprintHash
			FROM error_events AS e INNER JOIN (${Str.slice(selectAt.value + 4)(previousView)}) AS p ON e.SpanId = p.SpanId
			WHERE e.OrgId = '${ORG_ID}'`
		unrealLineage = Number(
			Str.trim(await clickhouseExec(`SELECT count() FROM (${actual} EXCEPT ${real})`, database)),
		)
	}, 180_000)

	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	})

	it("materializes every case", () => {
		assert.strictEqual(materialized, CASES.length)
	})

	it("records each re-keyed hash's previous hash exactly as the TS mirror does", () => {
		assert.isAbove(rekeyed, 0)
		assert.deepStrictEqual(
			{ strayLineage, missingLineage },
			{ strayLineage: 0, missingLineage: 0 },
			`replay with FINGERPRINT_FUZZ_SEED=${SEED}`,
		)
	})

	it("stores each error's previous hash exactly as the TS mirror derives it", () => {
		assert.strictEqual(wrongPrevious, 0, `replay with FINGERPRINT_FUZZ_SEED=${SEED}`)
	})

	it("names as previous hash only what the previous version's view hashed", () => {
		assert.strictEqual(unrealLineage, 0, `replay with FINGERPRINT_FUZZ_SEED=${SEED}`)
	})

	it("hashes, labels and picks the top frame exactly as the TS mirror does", () => {
		const shortest = Arr.map([...mismatches], (m) => ({
			...m,
			input: CASES[Number(Str.slice("case-".length)(m.SpanId))],
		}))
			.sort((a, b) => JSON.stringify(a.input).length - JSON.stringify(b.input).length)
			.slice(0, 3)
		assert.deepStrictEqual(
			shortest,
			[],
			`${mismatches.length}/${CASES.length} cases diverge; replay with FINGERPRINT_FUZZ_SEED=${SEED}`,
		)
	})
})
