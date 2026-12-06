/** The GitHub-backed source tools: typed output, and VCS failures mapped to what a model can act on. */
import { assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { IntegrationsUpstreamError, OrgId, UserId } from "@maple/domain/http"
import { McpToolOutputs, ReadSourceFileOutput } from "@maple/domain/mcp-outputs"
import {
	VcsSourceRepositoryNotFoundError,
	VcsSourceService,
} from "@maple/backend/services/integrations/vcs/VcsSourceService"
import { Effect, Layer, Schema } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { renderToolDoc, UNTRUSTED_TELEMETRY_NOTICE } from "../lib/tool-doc"
import { toolDocOf } from "./registry-core"
import { matchLines, registerSourceCodeTools, splitSearchPath } from "./source-code"
import type { McpToolError, McpToolRegistrar } from "./types"
import { ignoreFamily } from "./types"

interface Answer {
	readonly text: string
	readonly structured: unknown
}

type Run = (
	params: Readonly<Record<string, unknown>>,
) => Effect.Effect<Answer, McpToolError | Schema.SchemaError, CurrentMcpTenant | VcsSourceService>

const tools = new Map<string, Run>()
registerSourceCodeTools({
	family: ignoreFamily,
	define: (spec) => {
		const run = (params: Readonly<Record<string, unknown>>) =>
			Schema.decodeEffect(spec.parameters)(params).pipe(
				Effect.flatMap(spec.handler),
				Effect.map((output) => ({
					text: renderToolDoc(toolDocOf(spec, output)),
					structured: Schema.encodeUnknownSync(McpToolOutputs[spec.name])(output),
				})),
			)
		tools.set(spec.name, run as Run)
	},
} satisfies McpToolRegistrar)

const tenant = Layer.succeed(CurrentMcpTenant, {
	orgId: Schema.decodeSync(OrgId)("org_tools"),
	userId: Schema.decodeSync(UserId)("user_tools"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
} as CurrentMcpTenant["Service"])

const call = (
	name: string,
	params: Readonly<Record<string, unknown>>,
	service: Partial<VcsSourceService["Service"]>,
) =>
	tools.get(name)!(params).pipe(
		Effect.provide([tenant, Layer.succeed(VcsSourceService, service as VcsSourceService["Service"])]),
	)

const file = {
	path: "src/a.ts",
	sha: "blob1",
	htmlUrl: "https://github.com/octo/shop/blob/main/src/a.ts",
	size: 30,
	content: "one\ntwo\nthree\nfour",
	ref: "main",
}

describe("the source-code tools", () => {
	it.effect("reads a numbered range and offers the rest", () =>
		Effect.gen(function* () {
			const result = yield* call(
				"read_source_file",
				{ repository: "octo/shop", path: "src/a.ts", start_line: 2, end_line: 3 },
				{ readFile: () => Effect.succeed(file) },
			)
			assert.include(result.text, UNTRUSTED_TELEMETRY_NOTICE)
			assert.include(result.text, "```telemetry\n")
			assert.include(result.text, "2: two\n3: three")
			assert.include(result.text, "Lines: 2-3/4 · truncated")
			assert.include(
				result.text,
				'read_source_file repository="octo/shop" path="src/a.ts" ref="main" start_line=4',
			)
			const output = Schema.decodeUnknownSync(ReadSourceFileOutput)(result.structured)
			assert.deepStrictEqual(output.lines, ["two", "three"])
		}),
	)

	it.effect("does not count the trailing newline as another line", () =>
		Effect.gen(function* () {
			const result = yield* call(
				"read_source_file",
				{ repository: "octo/shop", path: "src/a.ts" },
				{ readFile: () => Effect.succeed({ ...file, content: `${file.content}\n` }) },
			)
			const output = Schema.decodeUnknownSync(ReadSourceFileOutput)(result.structured)
			assert.strictEqual(output.totalLines, 4)
			assert.strictEqual(output.truncated, false)
			assert.deepStrictEqual(output.lines, ["one", "two", "three", "four"])
		}),
	)

	it.effect("reports an inverted range against end_line", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				call(
					"read_source_file",
					{ repository: "octo/shop", path: "src/a.ts", start_line: 5, end_line: 2 },
					{},
				),
			)
			assert.strictEqual(error._tag, "@maple/mcp/errors/McpInvalidInputError")
			if (error._tag === "@maple/mcp/errors/McpInvalidInputError")
				assert.strictEqual(error.parameter, "end_line")
		}),
	)

	it.effect("splits a file path filter and reports the lines of the top match", () =>
		Effect.gen(function* () {
			const seen: Array<{ query: string; path: string | undefined }> = []
			const answer = yield* call(
				"search_source_code",
				{ repository: "octo/shop", query: "three", path: "./src/a.ts" },
				{
					searchCode: (_org, _repo, query, opts) => {
						seen.push({ query, path: opts.path })
						return Effect.succeed([
							{ path: "src/a.ts", sha: "blob1", htmlUrl: file.htmlUrl, snippets: ["three"] },
						])
					},
					readFile: () => Effect.succeed(file),
				},
			)
			assert.deepStrictEqual(seen, [{ query: "three filename:a.ts", path: "src" }])
			assert.include(answer.text, UNTRUSTED_TELEMETRY_NOTICE)
			assert.include(answer.text, "```telemetry\n")
			assert.include(answer.text, "Lines: 3")
			assert.include(answer.text, "start_line=1")
		}),
	)

	it.effect("refuses a search path that would add a qualifier of its own", () =>
		Effect.gen(function* () {
			const searched: Array<string> = []
			const error = yield* Effect.flip(
				call(
					"search_source_code",
					{ repository: "octo/shop", query: "three", path: "src repo:octo/other" },
					{
						searchCode: (_org, repo) => {
							searched.push(repo)
							return Effect.succeed([])
						},
					},
				),
			)
			assert.strictEqual(error._tag, "@maple/mcp/errors/McpInvalidInputError")
			assert.deepStrictEqual(searched, [])
		}),
	)

	it("splits search paths and finds match lines", () => {
		assert.deepStrictEqual(splitSearchPath("apps/api/"), { dir: "apps/api" })
		assert.deepStrictEqual(splitSearchPath("README.md"), { filename: "README.md" })
		assert.deepStrictEqual(matchLines("a\nFoo()\nb\nfoo", "foo", undefined), [2, 4])
		assert.deepStrictEqual(matchLines("x\n  bar(1)\n", "bar 1", "bar(1)"), [2])
	})

	it.effect("points an unconnected repository back at list_source_repositories", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				call(
					"search_source_code",
					{ repository: "octo/nope", query: "declined" },
					{
						searchCode: () =>
							Effect.fail(
								new VcsSourceRepositoryNotFoundError({
									repository: "octo/nope",
									message:
										"Repository 'octo/nope' is not connected to this Maple organization. Call list_source_repositories to see the available repositories.",
								}),
							),
					},
				),
			)
			assert.strictEqual(error._tag, "@maple/mcp/errors/McpInvalidInputError")
			if (error._tag === "@maple/mcp/errors/McpInvalidInputError") {
				assert.strictEqual(error.parameter, "repository")
				assert.include(error.message, "list_source_repositories")
			}
		}),
	)

	it.effect("reads a missing GitHub App as unavailable, without the env var names", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				call(
					"list_source_repositories",
					{},
					{
						listRepositories: () =>
							Effect.fail(
								new IntegrationsUpstreamError({
									message:
										"GitHub App is not configured (set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY)",
								}),
							),
					},
				),
			)
			assert.strictEqual(error._tag, "@maple/mcp/errors/McpUnavailableError")
			if (error._tag === "@maple/mcp/errors/McpUnavailableError") {
				assert.strictEqual(error.capability, "github_app")
				assert.notInclude(error.message, "GITHUB_APP")
			}
		}),
	)
})
