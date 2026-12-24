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
import { huntGroups, withBugHunt } from "./bug-hunt"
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
const FILES: ReadonlyArray<PullRequestFile> = Arr.map(["src/a.ts", "src/b.ts"], (path) => ({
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

/** Runs a hunt whose model plays `respond` for each call, given the call's prompt as JSON. */
const huntWith = async (
	respond: (prompt: string, call: number) => ReadonlyArray<Response.StreamPartEncoded>,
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
						Stream.suspend(() => {
							const prompt = JSON.stringify(options.prompt.content)
							prompts.push(prompt)
							return Stream.fromIterable(respond(prompt, prompts.length))
						}),
				}),
			),
		),
	}
	const executor: McpToolExecutorApi = {
		...noRepositoryWarmup,
		execute: (_tenant, name, input) =>
			Effect.sync(() => {
				asked.push(name)
				if (name === "pr_changed_files") return renderChangedFiles("octo/shop", 7, FILES)
				if (name === "pr_file_diff") {
					const { paths } = Schema.decodeUnknownSync(
						Schema.Struct({ paths: Schema.Array(Schema.String) }),
					)(input)
					return renderFileDiffs("octo/shop", 7, FILES, paths)
				}
				return { content: [{ type: "text" as const, text: `${name} ran` }] }
			}),
	}
	const review = {
		coverage: makeReviewCoverage(KICKOFF),
		ledger: makeReviewLedger(),
		childFindings: makeChildFindings(),
	}
	const usage = makeRunUsage()
	const start = await Effect.runPromise(
		withBugHunt(AGENTS["pr-review"], {
			model,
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
	it("briefs the pass with what the hunt found and counts its files as read", async () => {
		const { start, review, prompts, asked, usage } = await huntWith((_, call) =>
			call === 1
				? callTool("search_code", { searches: [{ pattern: "orders" }, { pattern: "retry" }] })
				: callTool("report_bugs", { findings: [BUG] }),
		)

		assert.include(start.text, KICKOFF)
		assert.include(start.text, "src/a.ts:1 (warn) `x` drops the last order")
		assert.deepEqual(review.coverage.unread(), [])
		assert.lengthOf(review.childFindings.hunted(), 1)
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
		// The report ends the hunt, and both calls are billed with the review.
		assert.lengthOf(prompts, 2)
		assert.strictEqual(usage.input, 2)
		assert.isTrue(
			Duration.isLessThanOrEqualTo(
				Duration.fromInputUnsafe(start.agent.budget.maxDuration),
				Duration.fromInputUnsafe(AGENTS["pr-review"].budget.maxDuration),
			),
		)
	})

	it("leaves the review as it was when the hunter never reports", async () => {
		const { start, review } = await huntWith(() => prose)

		assert.strictEqual(start.text, KICKOFF)
		assert.deepEqual(review.coverage.unread(), ["src/a.ts", "src/b.ts"])
		assert.lengthOf(review.childFindings.hunted(), 0)
	})

	it("tells a hunter that keeps reading when its last turn has come", async () => {
		const { review, prompts } = await huntWith((prompt) =>
			Str.includes("No more reads")(prompt)
				? callTool("report_bugs", { findings: [] })
				: callTool("read_code", { ranges: [{ path: "src/a.ts" }] }),
		)

		assert.lengthOf(prompts, 4)
		assert.deepEqual(review.coverage.unread(), [])
	})
})

it("huntGroups keeps neighbours together and gives an oversized file its own hunter", () => {
	const section = (path: string, size: number) => ({ path, text: Str.repeat(size)("x") })
	const groups = huntGroups([section("a", 40), section("b", 50), section("c", 200), section("d", 10)], 100)
	assert.deepEqual(
		Arr.map(groups, (group) => Arr.map(group, ({ path }) => path)),
		[["a", "b"], ["c"], ["d"]],
	)
})
