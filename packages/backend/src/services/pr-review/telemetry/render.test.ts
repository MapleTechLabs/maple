import {
	PrReviewContractBreak,
	PrReviewCostNote,
	PrReviewFinding,
	PrReviewHotFile,
	PrReviewLinkedIssue,
	PrReviewOperationTraffic,
	PrReviewPostMerge,
	PrReviewPostMergeIssue,
	PrReviewTelemetry,
	PrReviewTelemetryChange,
	PrReviewTelemetryReference,
} from "@maple/domain/http"
import { DateTime, Duration, Array as Arr, String as Str } from "effect"
import { assert, describe, it } from "vitest"
import {
	comparedOperations,
	missingAfterDeploy,
	operationRegressed,
	pickDeploy,
	POST_MERGE_EXACT_WAIT,
	renderPostMergeComment,
} from "./post-merge"
import {
	escapeCell,
	fixedContractBreaks,
	lineStillEmits,
	renderTelemetryKickoff,
	renderTelemetryMarkdown,
	telemetryFindings,
	weighByTraffic,
	withDismissals,
} from "./render"

const alertBreak = new PrReviewContractBreak({
	kind: "attribute",
	name: "payment.provider",
	path: "src/pay.ts",
	line: 12,
	references: [
		new PrReviewTelemetryReference({ kind: "alert", id: "rule-1", name: "Checkout by provider" }),
	],
	perDay: 1_000,
})
const dashboardBreak = new PrReviewContractBreak({
	kind: "span",
	name: "Payments.charge",
	path: "src/pay.ts",
	line: 30,
	references: [new PrReviewTelemetryReference({ kind: "dashboard", id: "d-1", name: "Payments" })],
	perDay: 50,
})
const hot = new PrReviewHotFile({
	path: "src/checkout.ts",
	perDay: 41_000,
	operations: [
		new PrReviewOperationTraffic({
			service: "api",
			spanName: "POST /checkout",
			perDay: 41_000,
			errorRate: 0.01,
			p95Ms: 300,
		}),
	],
})

const telemetry = (overrides: Partial<ConstructorParameters<typeof PrReviewTelemetry>[0]> = {}) =>
	new PrReviewTelemetry({
		windowDays: 7,
		services: ["api"],
		contractBreaks: [alertBreak, dashboardBreak],
		hotFiles: [hot],
		linkedIssues: [],
		costNotes: [],
		added: [],
		removed: [],
		...overrides,
	})

const finding = (overrides: Partial<ConstructorParameters<typeof PrReviewFinding>[0]> = {}) =>
	new PrReviewFinding({
		path: "src/checkout.ts",
		line: 3,
		category: "observability",
		checkId: "SPAN-03",
		severity: "info",
		title: "No span on the retry branch",
		body: "The retry is invisible.",
		...overrides,
	})

const PRIVATE = { isPrivate: true } as const
const PUBLIC = { isPrivate: false } as const

describe("telemetryFindings", () => {
	it("files an alert break as critical and a dashboard break as a warning", () => {
		const findings = telemetryFindings(telemetry(), PRIVATE)
		assert.deepStrictEqual(
			Arr.map(findings, (item) => [item.checkId, item.severity, item.title]),
			[
				[
					"TEL-01",
					"critical",
					"Removes `payment.provider`, which alert “Checkout by provider” reads",
				],
				["TEL-01", "warn", "Removes `Payments.charge`, which dashboard “Payments” reads"],
			],
		)
	})

	it("files a costly log line and a templated span name, and keeps cheap logs to the summary", () => {
		const findings = telemetryFindings(
			telemetry({
				contractBreaks: [],
				costNotes: [
					new PrReviewCostNote({ path: "a.ts", line: 1, kind: "log", gbPerMonth: 12, note: "n" }),
					new PrReviewCostNote({ path: "a.ts", line: 2, kind: "log", gbPerMonth: 0.4, note: "n" }),
					new PrReviewCostNote({ path: "a.ts", line: 3, kind: "span_name", note: "n" }),
				],
			}),
			PRIVATE,
		)
		assert.deepStrictEqual(
			Arr.map(findings, (item) => [item.checkId, item.severity, item.line]),
			[
				["TEL-02", "warn", 1],
				["TEL-03", "warn", 3],
			],
		)
	})

	it("drops a break the reviewer proved is still emitted", () => {
		const proved = withDismissals(telemetry(), [
			{ name: "payment.provider", path: "src/other.ts", line: 4 },
		])
		assert.deepStrictEqual(
			Arr.map(telemetryFindings(proved, PRIVATE), (item) => Str.split(",")(item.title)[0]),
			["Removes `Payments.charge`"],
		)
		assert.deepStrictEqual(proved.contractBreaks[0]?.dismissed, { path: "src/other.ts", line: 4 })
	})

	it("names no alert or dashboard on a public repository", () => {
		const findings = telemetryFindings(telemetry(), PUBLIC)
		assert.deepStrictEqual(
			Arr.map(findings, (item) => item.title),
			[
				"Removes `payment.provider`, which 1 alert reads",
				"Removes `Payments.charge`, which 1 dashboard reads",
			],
		)
		const text = Arr.join(
			Arr.map(findings, (item) => `${item.title} ${item.body}`),
			" ",
		)
		assert.notInclude(text, "Checkout by provider")
		assert.notInclude(text, "“Payments”")
	})
})

describe("weighByTraffic", () => {
	it("raises an observability note in a busy file to a warning and says why", () => {
		const [raised] = weighByTraffic([finding()], telemetry(), PRIVATE)
		assert.strictEqual(raised?.severity, "warn")
		assert.include(raised?.body ?? "", "41k calls a day")
		assert.include(raised?.body ?? "", "busiest")
	})

	it("names no span when it raises a note on a public repository", () => {
		const [raised] = weighByTraffic([finding()], telemetry(), PUBLIC)
		assert.strictEqual(raised?.severity, "warn")
		assert.notInclude(raised?.body ?? "", "busiest")
	})

	it("leaves other lenses, quiet files and existing warnings alone", () => {
		const kept = [
			new PrReviewFinding({
				path: "src/checkout.ts",
				line: 3,
				category: "correctness",
				severity: "info",
				title: "t",
				body: "b",
			}),
			finding({ path: "src/quiet.ts" }),
			finding({ severity: "warn" }),
		]
		assert.deepStrictEqual(weighByTraffic(kept, telemetry(), PRIVATE), kept)
	})
})

describe("lineStillEmits", () => {
	it("accepts only a telemetry call of the same kind, never a comment, log or plain string", () => {
		const content = Arr.join(
			[
				"a",
				'span.setAttribute("payment.provider", p)',
				'// "payment.provider"',
				'console.log("payment.provider")',
				'const note = "payment.provider"',
				"Effect.annotateCurrentSpan({",
				'	"payment.provider": p,',
			],
			"\n",
		)
		assert.isTrue(lineStillEmits(content, 2, "payment.provider", "attribute"))
		assert.isFalse(lineStillEmits(content, 2, "payment.provider", "span"))
		assert.isFalse(lineStillEmits(content, 3, "payment.provider", "attribute"))
		assert.isFalse(lineStillEmits(content, 4, "payment.provider", "attribute"))
		assert.isFalse(lineStillEmits(content, 5, "payment.provider", "attribute"))
		assert.isTrue(lineStillEmits(content, 7, "payment.provider", "attribute"))
		assert.isFalse(lineStillEmits(content, 99, "payment.provider", "attribute"))
	})

	it("escapes table cells so a backslash cannot unescape a pipe", () => {
		assert.strictEqual(escapeCell("a\\|b\nc"), "a\\|b c")
		assert.strictEqual(escapeCell("a\\\\|b|c"), "a\\\\\\|b\\|c")
		// A kept `\!` stays single, so `\![x](y)` cannot become `\\![x](y)`, a live image.
		assert.strictEqual(escapeCell("\\![x](https://maple.dev/x.png)"), "\\![x](https://maple.dev/x.png)")
	})
})

describe("fixedContractBreaks", () => {
	it("resolves an earlier break the pull request no longer causes", () => {
		const open = [
			{ title: "Removes `payment.provider`, which alert “x” reads", category: "observability" },
			{ title: "Removes `gone.key`, which alert “x” reads", category: "observability" },
		]
		assert.deepStrictEqual(
			Arr.map(fixedContractBreaks(open, telemetry()), (item) => item.title),
			["Removes `gone.key`, which alert “x” reads"],
		)
		assert.deepStrictEqual(fixedContractBreaks(open, undefined), [])
	})
})

describe("rendering", () => {
	it("states the breaks and traffic in the kickoff", () => {
		const text = Arr.join(renderTelemetryKickoff(telemetry(), { isPrivate: true }), "\n")
		assert.include(text, "`payment.provider` (attribute, ~1.0k/day) removed at src/pay.ts:12")
		assert.include(text, "telemetryDismissals")
		assert.include(text, "src/checkout.ts: ~41k calls/day")
		assert.include(text, "POST /checkout")
	})

	it("gives a public repository's kickoff counts, and no span or error text", () => {
		const facts = telemetry({
			linkedIssues: [
				new PrReviewLinkedIssue({
					issueId: "i-1",
					fingerprintHash: "fp-1",
					title: "TypeError: secret@example.com",
					service: "billing",
					path: "src/checkout.ts",
					topFrame: "src/checkout.ts:9",
					occurrences: 40,
					lastSeenAt: 0,
				}),
			],
		})
		const text = Arr.join(renderTelemetryKickoff(facts, { isPrivate: false }), "\n")
		assert.include(text, "src/checkout.ts: ~41k calls/day")
		assert.include(text, "An issue with 40 occurrences → src/checkout.ts")
		for (const leaked of ["POST /checkout", "secret@example.com", "billing", "src/checkout.ts:9"]) {
			assert.notInclude(text, leaked)
		}
	})

	it("says the check blocks only when the repository asked", () => {
		assert.include(
			Arr.join(renderTelemetryMarkdown(telemetry(), { blocking: true, isPrivate: true }), "\n"),
			"This check fails",
		)
		assert.notInclude(
			Arr.join(renderTelemetryMarkdown(telemetry(), { blocking: false, isPrivate: true }), "\n"),
			"This check fails",
		)
		assert.deepStrictEqual(renderTelemetryMarkdown(undefined, { blocking: false, isPrivate: true }), [])
	})

	it("names no alert, dashboard, span or error in a public repository's summary", () => {
		const text = Arr.join(
			renderTelemetryMarkdown(telemetry({ linkedIssues: [issue("a", "ForbiddenError", 4_600)] }), {
				blocking: false,
				isPrivate: false,
			}),
			"\n",
		)
		assert.include(text, "1 alert")
		assert.include(text, "1 open error group")
		for (const name of ["Checkout by provider", "“Payments”", "ForbiddenError", "POST /checkout"]) {
			assert.notInclude(text, name)
		}
	})

	const issue = (id: string, title: string, occurrences: number) =>
		new PrReviewLinkedIssue({
			issueId: id,
			fingerprintHash: `fp-${id}`,
			title,
			service: "alerting",
			path: "src/scheduled.ts",
			topFrame: "src/scheduled.ts:10",
			occurrences,
			lastSeenAt: 0,
		})

	// Separate fingerprints of one error read as the same row repeated.
	it("folds open errors with the same title, service and file into one summed row", () => {
		const text = Arr.join(
			renderTelemetryMarkdown(
				telemetry({
					contractBreaks: [],
					linkedIssues: [
						issue("a", "ForbiddenError", 4_600),
						issue("b", "ForbiddenError", 4_600),
						issue("c", "ForbiddenError", 4_600),
						issue("d", "WarehouseAuthError", 1_500),
					],
				}),
				{ blocking: false, isPrivate: true },
			),
			"\n",
		)
		assert.include(text, "<details><summary>Open errors in the changed files (2)</summary>")
		assert.include(text, "| ForbiddenError (3 issues) | alerting | 14k | `src/scheduled.ts` |")
		assert.include(text, "| WarehouseAuthError | alerting | 1.5k | `src/scheduled.ts` |")
		assert.notInclude(text, "<details open>")
	})

	// The comment keeps what needs action; traffic, the telemetry inventory and log costs are the check's.
	it("keeps only breaks and open errors in the brief comment section", () => {
		const full = telemetry({
			linkedIssues: [issue("a", "ForbiddenError", 10)],
			added: [
				new PrReviewTelemetryChange({ kind: "span", name: "Cache.read", path: "src/c.ts", line: 4 }),
			],
			costNotes: [
				new PrReviewCostNote({
					path: "src/c.ts",
					line: 9,
					kind: "log",
					gbPerMonth: 2,
					note: "about 2 GB a month",
				}),
			],
		})
		const brief = Arr.join(
			renderTelemetryMarkdown(full, { blocking: false, brief: true, isPrivate: true }),
			"\n",
		)
		assert.include(brief, "`payment.provider` (attribute")
		assert.include(brief, "Open errors in the changed files (1)")
		assert.notInclude(brief, "Production traffic")
		assert.notInclude(brief, "Telemetry this change adds and removes")
		assert.notInclude(brief, "Ingest cost of new log lines")
		const check = Arr.join(renderTelemetryMarkdown(full, { blocking: false, isPrivate: true }), "\n")
		assert.include(check, "Production traffic")
		assert.include(check, "Telemetry this change adds and removes (1)")
		assert.include(check, "Ingest cost of new log lines")
		// Nothing that needs action: the comment has no section at all.
		assert.deepStrictEqual(
			renderTelemetryMarkdown(telemetry({ contractBreaks: [] }), {
				blocking: false,
				brief: true,
				isPrivate: true,
			}),
			[],
		)
	})
})

describe("post-merge", () => {
	const at = (iso: string) => DateTime.makeUnsafe(iso)
	const merged = at("2026-10-07T10:00:00Z")
	const exactWaitOver = DateTime.addDuration(merged, POST_MERGE_EXACT_WAIT)
	const versions = [
		{
			service: "api",
			environment: "production",
			commitSha: "bbb",
			firstSeen: at("2026-10-07T10:10:00Z"),
		},
		{
			service: "api",
			environment: "production",
			commitSha: "AAA",
			firstSeen: at("2026-10-07T10:20:00Z"),
		},
	]

	const pick = (mergeCommitSha: string | null, overrides: Partial<Parameters<typeof pickDeploy>[0]> = {}) =>
		pickDeploy({
			versions,
			mergeCommitSha,
			mergedAt: merged,
			now: exactWaitOver,
			commitTimes: new Map(),
			exactOnly: false,
			...overrides,
		})

	it("prefers the merge commit's own version, else the first one after the merge", () => {
		assert.deepStrictEqual(pick("aaa"), { deploy: versions[1], exact: true })
		assert.deepStrictEqual(pick("ccc"), { deploy: versions[0], exact: false })
		const later = at("2026-10-07T11:00:00Z")
		assert.isUndefined(
			pick(null, { mergedAt: later, now: DateTime.addDuration(later, POST_MERGE_EXACT_WAIT) }),
		)
	})

	it("ignores a version of the merge commit first seen before the merge", () => {
		assert.deepStrictEqual(pick("aaa", { mergedAt: at("2026-10-07T10:30:00Z") }), undefined)
	})

	it("waits for the merge commit before a later version stands in", () => {
		assert.isUndefined(
			pick("ccc", { now: DateTime.subtractDuration(exactWaitOver, Duration.seconds(1)) }),
		)
		assert.deepStrictEqual(pick("aaa", { now: at("2026-10-07T10:25:00Z") }), {
			deploy: versions[1],
			exact: true,
		})
	})

	it("never stands in a version whose commit predates the merge, nor any when only the exact one will do", () => {
		assert.deepStrictEqual(pick("ccc", { commitTimes: new Map([["bbb", at("2026-10-07T09:00:00Z")]]) }), {
			deploy: versions[1],
			exact: false,
		})
		assert.isUndefined(pick("ccc", { exactOnly: true }))
	})

	it("calls a jump in error rate or latency a regression, never noise", () => {
		const base = { service: "api", spanName: "x", count: 100, errorCount: 1, p95Ms: 200 }
		assert.isTrue(operationRegressed(base, { ...base, errorCount: 8 }))
		assert.isTrue(operationRegressed(base, { ...base, p95Ms: 400 }))
		assert.isFalse(operationRegressed(base, { ...base, p95Ms: 250 }))
		assert.isFalse(operationRegressed(base, { ...base, count: 5, errorCount: 5 }))
	})

	it("compares the busiest operations and finds names that stopped arriving", () => {
		assert.deepStrictEqual(
			Arr.map(comparedOperations(telemetry()), (operation) => operation.spanName),
			["POST /checkout"],
		)
		assert.deepStrictEqual(missingAfterDeploy(telemetry(), new Set(["http.route"])), ["payment.provider"])
	})

	it("renders a clean follow-up", () => {
		const body = renderPostMergeComment(
			"r-1",
			new PrReviewPostMerge({
				deploy: {
					service: "api",
					environment: "production",
					commitSha: "abcdef123",
					firstSeen: DateTime.makeUnsafe(0),
					exact: true,
				},
				windowMinutes: 60,
				operations: [],
				newIssues: [],
				linkedIssues: [],
				missing: [],
				verdict: "clean",
			}),
			PRIVATE,
		)
		assert.include(body, "<!-- maple-pr-post-merge r-1 -->")
		assert.include(body, "Shipped clean")
		assert.include(body, "`abcdef1`")
		assert.include(body, "`api`")
	})

	it("names no service on a public repository's follow-up", () => {
		const body = renderPostMergeComment(
			"r-1",
			new PrReviewPostMerge({
				deploy: {
					service: "api",
					environment: "production",
					commitSha: "abcdef123",
					firstSeen: DateTime.makeUnsafe(0),
					exact: true,
				},
				windowMinutes: 60,
				operations: [],
				newIssues: [],
				linkedIssues: [],
				missing: [],
				verdict: "clean",
			}),
			PUBLIC,
		)
		assert.include(body, "Shipped clean")
		assert.notInclude(body, "`api`")
		assert.notInclude(body, "production")
	})
})

describe("repository links in telemetry text", () => {
	const SAME = "https://github.com/acme/web/blob/main/src/checkout.ts"
	const title = `Boom in [checkout](${SAME}) via [x](https://evil.example/a)`

	it("keeps same-repository links in the kickoff issue table", () => {
		const facts = telemetry({
			linkedIssues: [
				new PrReviewLinkedIssue({
					issueId: "i-1",
					fingerprintHash: "fp-1",
					title,
					service: "billing",
					path: "src/checkout.ts",
					topFrame: "src/checkout.ts:9",
					occurrences: 40,
					lastSeenAt: 0,
				}),
			],
		})
		const text = Arr.join(
			renderTelemetryMarkdown(facts, {
				blocking: false,
				isPrivate: true,
				repositoryUrl: "https://github.com/acme/web",
			}),
			"\n",
		)
		assert.include(text, `[checkout](${SAME})`)
		assert.notInclude(text, "evil.example")
	})

	it("keeps file names that look like domains literal in the traffic table", () => {
		const facts = telemetry({
			hotFiles: [new PrReviewHotFile({ path: "src/www.config.ts", perDay: 10, operations: [] })],
		})
		const text = Arr.join(renderTelemetryMarkdown(facts, { blocking: false, isPrivate: true }), "\n")
		assert.include(text, "| `src/www.config.ts` | 10 |")
		assert.notInclude(text, "link removed")
	})

	it("folds lone carriage returns so a name cannot break out of its code span", () => {
		const facts = telemetry({
			added: [
				new PrReviewTelemetryChange({
					kind: "span",
					name: "x\r\r![x](https://evil.example/a)\r\r",
					path: "src/a.ts",
					line: 1,
				}),
			],
		})
		const text = Arr.join(renderTelemetryMarkdown(facts, { blocking: false, isPrivate: true }), "\n")
		assert.notInclude(text, "\r")
	})

	it("keeps file paths and span names in one inert code span in the posted tables", () => {
		const evil = "a`![x](https://evil.example/p.png)`.ts"
		const facts = telemetry({
			hotFiles: [
				new PrReviewHotFile({
					path: evil,
					perDay: 10,
					operations: [
						new PrReviewOperationTraffic({
							service: "api",
							spanName: evil,
							perDay: 10,
							errorRate: 0,
							p95Ms: 1,
						}),
					],
				}),
			],
			linkedIssues: [
				new PrReviewLinkedIssue({
					issueId: "i-1",
					fingerprintHash: "fp-1",
					title: "Boom",
					service: "api",
					path: evil,
					topFrame: "x:1",
					occurrences: 1,
					lastSeenAt: 0,
				}),
			],
		})
		const text = Arr.join(renderTelemetryMarkdown(facts, { blocking: false, isPrivate: true }), "\n")
		assert.include(text, "Boom")
		// Backticks become quotes, so the markup cannot close the span and stays literal text.
		assert.include(text, "| `a'![x](https://evil.example/p.png)'.ts` |")
		assert.notMatch(text, /`!\[x\]/)
	})

	it("keeps same-repository links in the post-merge follow-up", () => {
		const body = renderPostMergeComment(
			"r-1",
			new PrReviewPostMerge({
				deploy: {
					service: "api",
					environment: "production",
					commitSha: "abcdef123",
					firstSeen: DateTime.makeUnsafe(0),
					exact: true,
				},
				windowMinutes: 60,
				operations: [],
				newIssues: [
					new PrReviewPostMergeIssue({
						issueId: "i-1",
						title,
						service: "api",
						beforePerHour: 0,
						afterPerHour: 3,
					}),
				],
				linkedIssues: [],
				missing: [],
				verdict: "regressed",
			}),
			{ isPrivate: true, htmlUrl: "https://github.com/acme/web" },
		)
		assert.include(body, `[checkout](${SAME})`)
		assert.notInclude(body, "evil.example")
	})
})
