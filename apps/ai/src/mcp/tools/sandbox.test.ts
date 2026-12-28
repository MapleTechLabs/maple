import { assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { IntegrationsUpstreamError, OrgId, UserId } from "@maple/domain/http"
import { SandboxRunCheckoutPending } from "@maple/domain/sandbox"
import {
	SandboxOutputLimitError,
	SandboxImplementation,
	SandboxSpawnError,
	type SandboxError,
} from "@maple/backend-security/sandbox/contract"
import {
	McpToolOutputs,
	SandboxExecOutput,
	SandboxGrepOutput,
	SandboxListFilesOutput,
	SandboxReadFileOutput,
} from "@maple/mcp-outputs"
import {
	VcsSourceRefNotFoundError,
	VcsSourceRepositoryNotFoundError,
} from "@maple/backend-vcs/VcsSourceService"
import { Effect, Layer, Schema, Array as Arr } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { renderToolDoc, UNTRUSTED_TELEMETRY_NOTICE } from "../lib/tool-doc"
import { toolDocOf } from "./registry-core"
import {
	RepoSandboxService,
	type RepoSandboxServiceApi,
	type SandboxCommandResult,
} from "@maple/backend-security/sandbox/RepoSandboxService"
import { registerSandboxTools } from "./sandbox"
import type { McpToolError, McpToolRegistrar } from "./types"
import { ignoreFamily } from "./types"

/** Every parameter the four tools accept; each test passes the subset its tool reads. */
interface SandboxToolParams {
	readonly repository: string
	readonly pattern?: string
	readonly path?: string
	readonly glob?: string
	readonly ref?: string
	readonly case_sensitive?: boolean
	readonly context_lines?: number
	readonly start_line?: number
	readonly end_line?: number
	readonly command?: string
	readonly args?: ReadonlyArray<string>
	readonly cwd?: string
	readonly timeout_seconds?: number
}

interface Answer {
	readonly text: string
	/** The encoded output, as it goes out on `structuredContent`. */
	readonly structured: unknown
}

type Run = (
	params: SandboxToolParams,
) => Effect.Effect<Answer, McpToolError | Schema.SchemaError, CurrentMcpTenant | RepoSandboxService>

/** Decode, handle, encode and render, as the registry does; failures stay typed for the assertions. */
const tools = new Map<string, Run>()
registerSandboxTools({
	family: ignoreFamily,
	define: (spec) => {
		const run = (params: SandboxToolParams) =>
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

const ok = (stdout: string, exitCode = 0, stderr = ""): SandboxCommandResult => ({
	exitCode,
	stdout,
	stderr,
	wallTimeMs: 12,
	truncated: false,
})

const call = (name: string, params: SandboxToolParams, service: Partial<RepoSandboxServiceApi>) =>
	tools.get(name)!(params).pipe(
		Effect.provide([tenant, Layer.succeed(RepoSandboxService, service as RepoSandboxServiceApi)]),
	)

/** The failure a call ended with. */
const failure = (name: string, params: SandboxToolParams, service: Partial<RepoSandboxServiceApi>) =>
	Effect.flip(call(name, params, service))

/** Asserts an invalid-input failure naming `parameter`, and returns its message. */
const invalidInput = (error: McpToolError | Schema.SchemaError, parameter: string | undefined): string => {
	if (error._tag !== "@maple/mcp/errors/McpInvalidInputError") {
		assert.fail(`expected McpInvalidInputError, got ${error._tag}`)
		return ""
	}
	assert.strictEqual(error.parameter, parameter)
	return error.message
}

const implementation = new SandboxImplementation({ isolation: "isolated", identity: "test" })
const spawnFailure = (message: string, cause: unknown): SandboxError =>
	new SandboxSpawnError({ implementation, command: "git", message, cause })

describe("the sandbox tools", () => {
	it.effect("renders grep matches and passes the search options through", () =>
		Effect.gen(function* () {
			{
				const seen: unknown[] = []
				const result = yield* call(
					"sandbox_grep",
					{
						repository: "octo/shop",
						pattern: "card declined",
						glob: "*.ts",
						case_sensitive: false,
						context_lines: 9,
					},
					{
						grep: (_org, target, options) => {
							seen.push(target, options)
							return Effect.succeed(ok("src/checkout.ts:2:throw new Error('card declined')"))
						},
					},
				)
				assert.include(result.text, "src/checkout.ts:2:")
				assert.include(result.text, "## Sandbox grep: `card declined`")
				assert.deepStrictEqual(seen[0], { repository: "octo/shop", ref: undefined })
				assert.deepStrictEqual(seen[1], {
					pattern: "card declined",
					path: undefined,
					glob: "*.ts",
					caseSensitive: false,
					// Clamped to the documented maximum rather than passed through.
					contextLines: 5,
				})
				const output = Schema.decodeUnknownSync(SandboxGrepOutput)(result.structured)
				assert.deepStrictEqual(output.lines, ["src/checkout.ts:2:throw new Error('card declined')"])
			}
			{
				// says so when nothing matched, and surfaces git's own errors
				const none = yield* call(
					"sandbox_grep",
					{ repository: "octo/shop", pattern: "nothing" },
					{ grep: () => Effect.succeed(ok("", 1)) },
				)
				assert.include(none.text, "No matches.")
				const broken = yield* failure(
					"sandbox_grep",
					{ repository: "octo/shop", pattern: "x" },
					{ grep: () => Effect.succeed(ok("", 129, "unknown option")) },
				)
				assert.include(invalidInput(broken, undefined), "unknown option")
			}
			{
				// explains a pattern git grep cannot compile against the pattern parameter
				const error = yield* failure(
					"sandbox_grep",
					{ repository: "octo/shop", pattern: "items[" },
					{
						grep: (_org, _target, options) =>
							Effect.succeed(
								ok(
									"",
									128,
									`fatal: command line, '${options.pattern}': Unmatched [, [^, [:, [., or [=`,
								),
							),
					},
				)
				const message = invalidInput(error, "pattern")
				// Not a parenthesis problem, so the pattern went to git as sent and git's error stands.
				assert.include(message, "'items[': Unmatched [")
				assert.include(message, "POSIX extended regex")
				assert.include(message, "escape")
			}
			{
				// searches unpaired parentheses as literal text, and says what it searched
				const sent: string[] = []
				const grep: RepoSandboxServiceApi["grep"] = (_org, _target, options) => {
					sent.push(options.pattern)
					return Effect.succeed(ok("src/api.ts:4:const res = await fetch(url)"))
				}
				const result = yield* call(
					"sandbox_grep",
					{ repository: "octo/shop", pattern: "withSpan|fetch(" },
					{ grep },
				)
				assert.include(result.text, "src/api.ts:4:")
				assert.include(result.text, "## Sandbox grep: `withSpan|fetch(`")
				assert.include(result.text, "Note: The pattern's parentheses do not balance")
				assert.include(result.text, "`withSpan|fetch\\(`")
				const output = Schema.decodeUnknownSync(SandboxGrepOutput)(result.structured)
				assert.strictEqual(output.pattern, "withSpan|fetch(")
				assert.strictEqual(output.searchedPattern, "withSpan|fetch\\(")
				// Only the parentheses with no partner: a real group and an escaped one are kept.
				yield* call("sandbox_grep", { repository: "octo/shop", pattern: "(get|set)Item(" }, { grep })
				yield* call(
					"sandbox_grep",
					{ repository: "octo/shop", pattern: "it(|test(|run\\(" },
					{ grep },
				)
				yield* call("sandbox_grep", { repository: "octo/shop", pattern: "done)" }, { grep })
				yield* call("sandbox_grep", { repository: "octo/shop", pattern: "[^)]call(" }, { grep })
				assert.deepStrictEqual(sent, [
					"withSpan|fetch\\(",
					"(get|set)Item\\(",
					"it\\(|test\\(|run\\(",
					"done\\)",
					"[^)]call\\(",
				])
			}
		}),
	)

	it.effect("says when the byte cap cut an answer, and never claims lines it did not return", () =>
		Effect.gen(function* () {
			const cut = (stdout: string) => Effect.succeed({ ...ok(stdout), truncated: true })
			const file = yield* call(
				"sandbox_read_file",
				{ repository: "octo/shop", path: "src/a.ts", start_line: 11, end_line: 400 },
				{ readFile: () => cut("11: one\n12: two\n13: thr") },
			)
			const read = Schema.decodeUnknownSync(SandboxReadFileOutput)(file.structured)
			assert.deepStrictEqual(read.lines, ["11: one", "12: two"])
			assert.strictEqual(read.endLine, 12)
			assert.include(file.text, "Output was cut at 48 KiB.")
			assert.include(file.text, "start_line=13")

			const minified = yield* call(
				"sandbox_read_file",
				{ repository: "octo/shop", path: "dist/a.js", start_line: 3 },
				{ readFile: () => cut("3: var a=1;var b") },
			)
			assert.strictEqual(
				Schema.decodeUnknownSync(SandboxReadFileOutput)(minified.structured).lineCut,
				true,
			)
			assert.include(minified.text, "Line 3 alone is longer than that and only its start is shown.")

			const grep = yield* call(
				"sandbox_grep",
				{ repository: "octo/shop", pattern: "x" },
				{ grep: () => cut("a.ts:1:x\nb.ts:2:x\nc.ts:3") },
			)
			assert.include(grep.text, "Output was cut at 48 KiB.")
			assert.include(grep.text, "Showing 2 lines.")

			const files = yield* call(
				"sandbox_list_files",
				{ repository: "octo/shop" },
				{ listFiles: () => cut("a.ts\nb.ts\nsrc/chec") },
			)
			assert.include(files.text, "Showing 2 entries.")
		}),
	)

	it.effect("passes a pattern whose groups balance to git exactly as sent", () =>
		Effect.gen(function* () {
			{
				const sent: string[] = []
				const grep: RepoSandboxServiceApi["grep"] = (_org, _target, options) => {
					sent.push(options.pattern)
					return Effect.succeed(ok("src/a.ts:1:x"))
				}
				const patterns = [
					"(foo|bar)baz",
					"handle\\(event\\)",
					"((a|b)c)+",
					"[()]x",
					"[]()]x",
					"[[:alpha:](]+",
					"a\\\\(b)",
					"()",
				]
				const results = yield* Effect.forEach(patterns, (pattern) =>
					call("sandbox_grep", { repository: "octo/shop", pattern }, { grep }),
				)
				assert.deepStrictEqual(sent, patterns)
				assert.notInclude(
					Arr.join(
						Arr.map(results, (result) => result.text),
						"\n",
					),
					"Note:",
				)
				const output = Schema.decodeUnknownSync(SandboxGrepOutput)(results[0]?.structured)
				assert.notProperty(output, "searchedPattern")
			}
			{
				// caps grep output and says how much there was
				const lines = Array.from({ length: 250 }, (_, index) => `src/a.ts:${index + 1}:x`)
				const result = yield* call(
					"sandbox_grep",
					{ repository: "octo/shop", pattern: "x" },
					{ grep: () => Effect.succeed(ok(Arr.join(lines, "\n"))) },
				)
				assert.include(result.text, "Showing 200 of 250 lines.")
				assert.notInclude(result.text, "src/a.ts:201:x")
			}
			{
				// numbers the read range and reports the file's length
				const result = yield* call(
					"sandbox_read_file",
					{ repository: "octo/shop", path: "src/checkout.ts", start_line: 2, end_line: 3 },
					{ readFile: () => Effect.succeed(ok("2: two\n3: three\n__MAPLE_TOTAL_LINES__ 10\n")) },
				)
				assert.include(result.text, "Lines: 2-3/10 · truncated")
				assert.include(result.text, "2: two\n3: three")
				assert.notInclude(result.text, "__MAPLE_TOTAL_LINES__")
				// The rest of the file is one typed call away.
				assert.include(
					result.text,
					'sandbox_read_file repository="octo/shop" path="src/checkout.ts" start_line=4',
				)
				const output = Schema.decodeUnknownSync(SandboxReadFileOutput)(result.structured)
				assert.strictEqual(output.totalLines, 10)
			}
			{
				// refuses a start past the file's last line, naming how long the file is
				const past = yield* failure(
					"sandbox_read_file",
					{ repository: "octo/shop", path: "src/a.ts", start_line: 500 },
					{ readFile: () => Effect.succeed(ok("__MAPLE_TOTAL_LINES__ 100\n")) },
				)
				assert.include(
					invalidInput(past, "start_line"),
					"start_line 500 is past the end of 'src/a.ts', which has 100 lines.",
				)
			}
			{
				// reports an inverted line range and an unreadable file against the parameter to fix
				const never = () => Effect.die("the tool should have refused before calling the service")
				const inverted = yield* failure(
					"sandbox_read_file",
					{ repository: "octo/shop", path: "src/a.ts", start_line: 20, end_line: 10 },
					{ readFile: never },
				)
				assert.include(
					invalidInput(inverted, "end_line"),
					"end_line must be greater than or equal to start_line",
				)
				const missing = yield* failure(
					"sandbox_read_file",
					{ repository: "octo/shop", path: "src/gone.ts" },
					{ readFile: () => Effect.succeed(ok("", 2, "awk: cannot open src/gone.ts")) },
				)
				assert.include(invalidInput(missing, "path"), "No readable file 'src/gone.ts' at that ref")
			}
			{
				// names the tracked files that share a missed file's name
				const missing = yield* failure(
					"sandbox_read_file",
					{ repository: "octo/shop", path: "packages/db/AGENTS.md", ref: "abc123" },
					{
						readFile: () =>
							Effect.succeed(
								ok(
									"__MAPLE_SAME_NAME__ AGENTS.md\n__MAPLE_SAME_NAME__ apps/web/AGENTS.md\n__MAPLE_SAME_NAME_TOTAL__ 11\n",
									1,
									"'packages/db/AGENTS.md' is not a tracked file at this commit",
								),
							),
					},
				)
				const message = invalidInput(missing, "path")
				assert.include(message, "No file 'packages/db/AGENTS.md' at ref 'abc123'.")
				assert.include(
					message,
					"Tracked files named 'AGENTS.md': AGENTS.md, apps/web/AGENTS.md and 9 more",
				)
				assert.notInclude(message, "directory does not exist")
			}
		}),
	)

	it.effect("says when no file has the name, where the path stops, and which commit it read", () =>
		Effect.gen(function* () {
			{
				const read = (params: SandboxToolParams, stdout: string) =>
					failure("sandbox_read_file", params, {
						readFile: () => Effect.succeed(ok(stdout, 1, "")),
					})
				const path = "apps/api/src/billing/provider-http.ts"
				const none = yield* read(
					{ repository: "octo/shop", path },
					"__MAPLE_NEAREST_DIR__ apps/api/src\n__MAPLE_SAME_NAME_TOTAL__ 0\n",
				)
				const message = invalidInput(none, "path")
				assert.include(message, `No file '${path}' at the repository's tracked branch.`)
				assert.include(message, "No tracked file is named 'provider-http.ts' anywhere")
				assert.include(message, "the deepest one that does is 'apps/api/src'")
				// The usual cause: a file the pull request adds, read without the head as `ref`.
				assert.include(message, "No `ref` was passed")
				const rootless = yield* read(
					{ repository: "octo/shop", path: "docs/CLAUDE.md", ref: "abc123" },
					"__MAPLE_NEAREST_DIR__ .\n__MAPLE_SAME_NAME_TOTAL__ 0\n",
				)
				assert.include(
					invalidInput(rootless, "path"),
					"the deepest one that does is the repository root",
				)
				const directory = yield* read(
					{ repository: "octo/shop", path: "src" },
					"__MAPLE_IS_DIRECTORY__\n",
				)
				assert.include(invalidInput(directory, "path"), "'src' is a directory, not a file")
			}
			{
				// refuses paths that leave the repository before touching the sandbox
				const read = yield* failure(
					"sandbox_read_file",
					{ repository: "octo/shop", path: "../secrets" },
					{},
				)
				invalidInput(read, "path")
				const exec = yield* failure(
					"sandbox_exec",
					{ repository: "octo/shop", command: "/bin/sh", args: [] },
					{},
				)
				invalidInput(exec, "command")
			}
			{
				// renders exec output and turns a contract failure into a tool error the model can act on
				const result = yield* call(
					"sandbox_exec",
					{ repository: "octo/shop", command: "wc", args: ["-l", "README.md"] },
					{ exec: () => Effect.succeed(ok("3 README.md\n")) },
				)
				assert.include(result.text, "3 README.md")
				const output = Schema.decodeUnknownSync(SandboxExecOutput)(result.structured)
				assert.deepStrictEqual(output.args, ["-l", "README.md"])
				const error = yield* failure(
					"sandbox_exec",
					{ repository: "octo/shop", command: "cat", args: ["big"] },
					{
						exec: () =>
							Effect.fail(
								new SandboxOutputLimitError({
									implementation,
									stream: "stdout",
									limit: 49152,
									observed: 100000,
								}),
							),
					},
				)
				assert.include(invalidInput(error, undefined), "exceeded 48 KiB")
			}
			{
				// reads a clone still running as not ready, with a retry hint
				const error = yield* failure(
					"sandbox_grep",
					{ repository: "octo/shop", pattern: "x" },
					{
						grep: () =>
							Effect.fail(
								spawnFailure(
									"The checkout of octo/shop at abc is still being cloned after 90s. The clone continues in the background: gather other evidence first and come back to this repository later rather than calling again immediately.",
									new SandboxRunCheckoutPending({ message: "still preparing" }),
								),
							),
					},
				)
				assert.strictEqual(error._tag, "@maple/mcp/errors/McpNotReadyError")
				if (error._tag === "@maple/mcp/errors/McpNotReadyError") {
					assert.isAbove(error.retryAfterSeconds, 0)
					assert.include(error.message, "gather other evidence first")
				}
			}
		}),
	)

	it.effect("maps the checkout's VCS failures by tag", () =>
		Effect.gen(function* () {
			{
				const failWith = (cause: unknown) => ({
					listFiles: () => Effect.fail(spawnFailure("resolve failed", cause)),
				})
				const repo = yield* failure(
					"sandbox_list_files",
					{ repository: "octo/nope" },
					failWith(
						new VcsSourceRepositoryNotFoundError({
							repository: "octo/nope",
							message:
								"Repository 'octo/nope' is not connected to this Maple organization. Call list_source_repositories to see the available repositories.",
						}),
					),
				)
				assert.include(invalidInput(repo, "repository"), "list_source_repositories")
				const ref = yield* failure(
					"sandbox_list_files",
					{ repository: "octo/shop", ref: "1.2.3" },
					failWith(
						new VcsSourceRefNotFoundError({
							repository: "octo/shop",
							ref: "1.2.3",
							message:
								"No ref '1.2.3' exists in 'octo/shop'. A service version string is not a git ref.",
						}),
					),
				)
				assert.include(invalidInput(ref, "ref"), "No ref '1.2.3'")
				const app = yield* failure(
					"sandbox_list_files",
					{ repository: "octo/shop" },
					failWith(
						new IntegrationsUpstreamError({
							message:
								"GitHub App is not configured (set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY)",
						}),
					),
				)
				assert.strictEqual(app._tag, "@maple/mcp/errors/McpUnavailableError")
				if (app._tag === "@maple/mcp/errors/McpUnavailableError") {
					assert.strictEqual(app.capability, "github_app")
					assert.notInclude(app.message, "GITHUB_APP_ID")
				}
			}
			{
				// validates the trimmed value, because that is the one the service receives
				const never = () => Effect.die("the tool should have refused before calling the service")
				// Untrimmed, `" ../etc"` splits into `[" ..", "etc"]`, so a check that runs
				// before the trim sees no traversal segment while git sees one.
				for (const [tool, params] of [
					["sandbox_grep", { repository: "octo/shop", pattern: "x", path: " ../etc" }],
					["sandbox_grep", { repository: "octo/shop", pattern: "x", path: " /etc" }],
					["sandbox_list_files", { repository: "octo/shop", path: " ../etc" }],
					["sandbox_read_file", { repository: "octo/shop", path: " ../etc" }],
					["sandbox_exec", { repository: "octo/shop", command: "wc", cwd: " ../etc" }],
				] satisfies Array<[string, SandboxToolParams]>) {
					const error = yield* failure(tool, params, {
						grep: never,
						listFiles: never,
						readFile: never,
						exec: never,
					})
					assert.include(
						invalidInput(error, tool === "sandbox_exec" ? "cwd" : "path"),
						"repository-relative",
					)
				}
			}
			{
				// refuses a ref outside git's grammar on every tool, grep included
				const never = () => Effect.die("the tool should have refused before calling the service")
				// A `..` in a ref is normalised away in the provider URL and would walk an
				// installation-wide credential onto a repository the org never connected.
				for (const [tool, params] of [
					["sandbox_grep", { repository: "octo/shop", pattern: "x", ref: "main/../../other/x" }],
					["sandbox_list_files", { repository: "octo/shop", ref: "main/../../other/x" }],
					[
						"sandbox_read_file",
						{ repository: "octo/shop", path: "a.ts", ref: "main/../../other/x" },
					],
					["sandbox_exec", { repository: "octo/shop", command: "wc", ref: "main/../../other/x" }],
				] satisfies Array<[string, SandboxToolParams]>) {
					const error = yield* failure(tool, params, {
						grep: never,
						listFiles: never,
						readFile: never,
						exec: never,
					})
					assert.include(invalidInput(error, "ref"), "branch, tag, or commit SHA")
				}
			}
			{
				// lists files sorted, with the structured output
				const result = yield* call(
					"sandbox_list_files",
					{ repository: "octo/shop", path: "src" },
					{ listFiles: () => Effect.succeed(ok("src/b.ts\nsrc/a.ts\n")) },
				)
				assert.include(result.text, "- src/a.ts\n- src/b.ts")
				const output = Schema.decodeUnknownSync(SandboxListFilesOutput)(result.structured)
				assert.deepStrictEqual(output.files, ["src/a.ts", "src/b.ts"])
			}
			{
				// keeps blank lines in a file read, so the numbering matches the reported range
				const result = yield* call(
					"sandbox_read_file",
					{ repository: "octo/shop", path: "src/a.ts", start_line: 1, end_line: 4 },
					{
						readFile: () =>
							Effect.succeed(
								ok("1: const a = 1\n2: \n3: \n4: const b = 2\n__MAPLE_TOTAL_LINES__ 4\n"),
							),
					},
				)
				assert.include(result.text, "2: ")
				assert.include(result.text, "3: ")
				assert.include(result.text, "4: const b = 2")
			}
		}),
	)

	it.effect("emits untrusted framing on all four sandbox tools", () =>
		Effect.gen(function* () {
			const grep = yield* call(
				"sandbox_grep",
				{ repository: "octo/shop", pattern: "x" },
				{ grep: () => Effect.succeed(ok("src/a.ts:1:x")) },
			)
			const list = yield* call(
				"sandbox_list_files",
				{ repository: "octo/shop" },
				{ listFiles: () => Effect.succeed(ok("src/a.ts\n")) },
			)
			const read = yield* call(
				"sandbox_read_file",
				{ repository: "octo/shop", path: "src/a.ts" },
				{ readFile: () => Effect.succeed(ok("1: const a = 1\n__MAPLE_TOTAL_LINES__ 1\n")) },
			)
			const exec = yield* call(
				"sandbox_exec",
				{ repository: "octo/shop", command: "wc", args: ["-l", "src/a.ts"] },
				{ exec: () => Effect.succeed(ok("1 src/a.ts\n", 0, "warn\n")) },
			)
			for (const res of [grep, list, read, exec]) {
				assert.include(res.text, UNTRUSTED_TELEMETRY_NOTICE)
			}
			for (const res of [grep, read, exec]) {
				assert.include(res.text, "```telemetry\n")
			}
		}),
	)
})
