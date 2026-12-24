/** The hunt a review starts with, over a scripted model and the real diff renderers. */
import * as Policy from "@maple/domain/policy"
import { OrgId, type PullRequestFile, type TenantContext, UserId } from "@maple/domain/http"
import { layerLlm, type ResolvedModel } from "@maple/ai-platform/llm"
import { Array as Arr, Duration, Effect, Layer, Schema, Stream, String as Str } from "effect"
import { LanguageModel, type Response } from "effect/ai"
import * as AiModel from "effect/ai/Model"
import { assert, describe, it } from "vitest"
import { noRepositoryWarmup } from "../../../test/chat/tool-executor"
import type { McpToolExecutorApi } from "../../mcp/dispatcher"
import { renderChangedFiles, renderFileDiffs } from "../../mcp/tools/pull-request"
import { AGENTS } from "../agents"
import { makeRunUsage } from "../usage"
import { huntGroups, settleFinding, withBugHunt } from "./bug-hunt"
import { makeChildFindings } from "./child-findings"
import { makeReviewCoverage } from "./coverage"
import { makeReviewLedger } from "./ledger"

const TENANT: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}
const KICKOFF =
	"The repository rules of octo/shop.\n\nReview pull request #7 of octo/shop.\n\n> Retries orders."
const CHANGED: ReadonlyArray<PullRequestFile> = Arr.map(["src/a.ts", "src/b.ts"], (path) => ({
	path,
	previousPath: null,
	status: "modified" as const,
	additions: 1,
	deletions: 0,
	patch: "@@ -1 +1 @@\n+x",
}))
const BUG = {
	path: "src/a.ts",
	line: 1,
	category: "correctness",
	severity: "warn",
	title: "`x` drops the last order",
	body: "An odd count loses one.",
}
const USAGE = { inputTokens: { total: 1, uncached: 1 }, outputTokens: { total: 1, text: 1 } }

const callTool = (name: string, params: unknown): ReadonlyArray<Response.StreamPartEncoded> => [
	{ type: "tool-call", id: `call-${name}`, name, params },
	{ type: "finish", reason: "tool-calls", usage: USAGE },
]
const prose: ReadonlyArray<Response.StreamPartEncoded> = [
	{ type: "text-start", id: "t" },
	{ type: "text-delta", id: "t", delta: "Looks fine to me." },
	{ type: "text-end", id: "t" },
	{ type: "finish", reason: "stop", usage: USAGE },
]

const report = (items: ReadonlyArray<unknown>) => callTool("report", { report: items })
const isCheck = Str.includes("<finding n=")
const HOLDS = { n: 1, real: true, introduced: true, weight: "bug", reason: "src/a.ts:1 drops it" }

/** Runs a hunt whose hunters and checkers both play `respond` for each call, given the call's prompt as JSON. */
const huntWith = async (
	respond: (prompt: string, call: number) => ReadonlyArray<Response.StreamPartEncoded>,
	delayMs = 0,
	earlier: ReadonlyArray<typeof BUG> = [],
	files: ReadonlyArray<PullRequestFile> = CHANGED,
) => {
	const prompts: Array<string> = []
	const asked: Array<string> = []
	const model: ResolvedModel = {
		provider: "openrouter",
		content: "record",
		name: "scripted",
		limits: { context: 100_000, output: 4_000 },
		layer: AiModel.make(
			"openrouter",
			"scripted",
			Layer.effect(
				LanguageModel.LanguageModel,
				LanguageModel.make({
					generateText: () => Effect.die("a hunter streams"),
					streamText: (options) =>
						Stream.unwrap(
							Effect.sleep(delayMs).pipe(
								Effect.map(() => {
									const prompt = JSON.stringify(options.prompt.content)
									prompts.push(prompt)
									return Stream.fromIterable(respond(prompt, prompts.length))
								}),
							),
						),
				}),
			),
		),
	}
	const executor: McpToolExecutorApi = {
		...noRepositoryWarmup,
		execute: (_tenant, name, input) =>
			Effect.sync(() => {
				asked.push(name)
				if (name === "pr_changed_files") return renderChangedFiles("octo/shop", 7, files)
				if (name === "pr_file_diff") {
					const { paths } = Schema.decodeUnknownSync(
						Schema.Struct({ paths: Schema.Array(Schema.String) }),
					)(input)
					return renderFileDiffs("octo/shop", 7, files, paths)
				}
				return { content: [{ type: "text" as const, text: `${name} ran` }] }
			}),
	}
	const review = {
		coverage: makeReviewCoverage(KICKOFF),
		ledger: makeReviewLedger(),
		childFindings: makeChildFindings([], earlier),
	}
	const usage = makeRunUsage()
	const start = await Effect.runPromise(
		withBugHunt(AGENTS["pr-review"], {
			model,
			checker: model,
			executor,
			tenant: TENANT,
			pullRequest: { repository: "octo/shop", number: 7 },
			headSha: "abc123",
			kickoff: KICKOFF,
			review,
			usage,
		}).pipe(Effect.provide(layerLlm({}))),
	)
	return { start, review, prompts, asked, usage }
}

describe("withBugHunt", () => {
	it("briefs the pass with what the hunt found and the check kept, and counts its files as read", async () => {
		const { start, review, prompts, asked, usage } = await huntWith((prompt, call) =>
			isCheck(prompt)
				? report([HOLDS])
				: call === 1
					? callTool("search_code", { searches: [{ pattern: "orders" }, { pattern: "retry" }] })
					: report([BUG]),
		)

		assert.isTrue(start.hunted)
		assert.include(start.text, KICKOFF)
		assert.include(start.text, "src/a.ts:1 (warn) `x` drops the last order")
		assert.deepEqual(review.coverage.unread(), [])
		// Read for bugs alone, so the pass is still held to reading both.
		assert.deepEqual(review.coverage.unreadByPass(), ["src/a.ts", "src/b.ts"])
		assert.lengthOf(review.childFindings.hunted(), 1)
		assert.notInclude(start.text, "NOT CHECKED")
		// Both diffs and the description open the hunt; the repository's rules do not.
		const opening = Arr.getUnsafe(prompts, 0)
		assert.include(opening, "### src/a.ts")
		assert.include(opening, "### src/b.ts")
		assert.include(opening, "Retries orders.")
		assert.notInclude(opening, "The repository rules of")
		assert.lengthOf(
			Arr.filter(asked, (name) => name === "sandbox_grep"),
			2,
		)
		// A report ends its run: two calls of the hunter and one of the checker, billed with the review.
		assert.lengthOf(prompts, 3)
		assert.strictEqual(usage.input, 3)
	})

	it("gives the pass what the hunt left of its clock", async () => {
		const { start } = await huntWith((prompt) => (isCheck(prompt) ? report([HOLDS]) : report([BUG])), 5)
		const given = Duration.toMillis(Duration.fromInputUnsafe(AGENTS["pr-review"].budget.maxDuration))
		const left = Duration.toMillis(Duration.fromInputUnsafe(start.agent.budget.maxDuration))
		assert.isBelow(left, given)
	})

	it("replaces what an earlier attempt hunted in the files it covers", async () => {
		const { review } = await huntWith((prompt) => (isCheck(prompt) ? prose : report([BUG])), 0, [
			{ ...BUG, title: "The last order is lost" },
		])
		assert.deepEqual(
			Arr.map(review.childFindings.hunted(), ({ title }) => title),
			[BUG.title],
		)
	})

	it("drops a finding the check refutes, and still counts the diff as read", async () => {
		const { start, review } = await huntWith((prompt) =>
			isCheck(prompt) ? report([{ ...HOLDS, real: false }]) : report([BUG]),
		)

		assert.lengthOf(review.childFindings.hunted(), 0)
		assert.include(start.text, "Nothing it found held.")
		assert.deepEqual(review.coverage.unread(), [])
	})

	it("keeps every finding when the checker never reports", async () => {
		const { start, review } = await huntWith((prompt) => (isCheck(prompt) ? prose : report([BUG])))

		assert.lengthOf(review.childFindings.hunted(), 1)
		assert.include(start.text, "NOT CHECKED src/a.ts:1")
	})

	it("stops asking for a path that comes back under another name", async () => {
		const { review } = await huntWith(
			(prompt) => (isCheck(prompt) ? prose : report([])),
			0,
			[],
			[{ ...Arr.getUnsafe(CHANGED, 0), path: " src/a.ts" }, Arr.getUnsafe(CHANGED, 0)],
		)
		assert.notInclude(review.coverage.unread(), "src/a.ts")
	})

	it("leaves a file whose diff was cut to the pass, with what an earlier attempt found there", async () => {
		const long = Arr.join(
			Arr.makeBy(2_000, (n) => `+line ${n}`),
			"\n",
		)
		const { start, review } = await huntWith(
			(prompt) => (isCheck(prompt) ? prose : report([])),
			0,
			[{ ...BUG, path: "src/long.ts", line: 1_900 }],
			[
				...CHANGED,
				{ ...Arr.getUnsafe(CHANGED, 0), path: "src/long.ts", patch: `@@ -0,0 +1,2000 @@\n${long}` },
			],
		)
		assert.deepEqual(review.coverage.unread(), ["src/long.ts"])
		assert.deepEqual(
			Arr.map(review.childFindings.hunted(), ({ path }) => path),
			["src/long.ts"],
		)
		assert.include(start.text, "review them in full, for bugs too: src/long.ts")
	})

	it("leaves the review as it was when the hunter never reports", async () => {
		const { start, review } = await huntWith(() => prose)

		assert.isFalse(start.hunted)
		assert.strictEqual(start.text, KICKOFF)
		assert.deepEqual(review.coverage.unread(), ["src/a.ts", "src/b.ts"])
		assert.lengthOf(review.childFindings.hunted(), 0)
	})

	it.each([
		["this one's hunters all fail", CHANGED],
		["no diff loads", []],
	])("tells a full review what an earlier attempt hunted when %s", async (_, files) => {
		const { start, review } = await huntWith(() => prose, 0, [BUG], files)

		assert.isFalse(start.hunted)
		assert.lengthOf(review.childFindings.hunted(), 1)
		assert.include(start.text, "Findings of an earlier attempt")
		assert.include(start.text, "src/a.ts:1 (warn)")
		assert.notInclude(start.text, "do not call review_files")
	})

	it("tells a hunter that keeps reading when its last turn has come", async () => {
		const { review, prompts } = await huntWith((prompt) =>
			Str.includes("No more reads")(prompt)
				? report([])
				: callTool("read_code", { ranges: [{ path: "src/a.ts" }] }),
		)

		assert.lengthOf(prompts, 4)
		assert.deepEqual(review.coverage.unread(), [])
	})
})

it("settleFinding posts a bug as a warning at least, and a minor point as a note", () => {
	const verdict = { ...HOLDS, weight: "bug" as const }
	const severities = (severity: string, change: Partial<typeof verdict> | { weight: "minor" } = {}) =>
		Arr.map(settleFinding({ ...BUG, severity }, { ...verdict, ...change }), (finding) => finding.severity)
	assert.deepEqual(severities("critical"), ["critical"])
	assert.deepEqual(severities("info"), ["warn"])
	assert.deepEqual(severities("critical", { weight: "minor" }), ["info"])
	assert.deepEqual(severities("critical", { introduced: false }), [])
	assert.deepEqual(settleFinding(BUG, undefined), [BUG])
})

it("huntGroups keeps neighbours together and gives an oversized file its own hunter", () => {
	const section = (path: string, size: number) => ({ path, text: Str.repeat(size)("x") })
	const groups = huntGroups([section("a", 40), section("b", 50), section("c", 200), section("d", 10)], 100)
	assert.deepEqual(
		Arr.map(groups, (group) => Arr.map(group, ({ path }) => path)),
		[["a", "b"], ["c"], ["d"]],
	)
})
