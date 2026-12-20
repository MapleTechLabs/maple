import { assert, describe, it } from "@effect/vitest"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { OrgId } from "@maple/domain/http"
import {
	Sandbox,
	SandboxExited,
	SandboxOutput,
	SandboxStarted,
	SandboxResourceUse,
} from "@maple/backend-security/sandbox/contract"
import { Duration, Effect, Layer, Schema, Stream, String as Str } from "effect"
import { gitPathspec, missedFile, RepoSandboxService } from "./RepoSandboxService"
import { IMPLEMENTATION } from "./CloudflareRepoSandbox"

const ORG = Schema.decodeSync(OrgId)("org_git_test")

/** A file outside the checkout that no tool may ever return. */
const SENTINEL = `${mkdtempSync(`${tmpdir()}/maple-outside-`)}/secret.txt`
const SENTINEL_BODY = "the-sentinel-must-not-be-read\n"
writeFileSync(SENTINEL, SENTINEL_BODY)

/**
 * A repository the tests run the real argument vectors against.
 *
 * This is the point of the file. Every other sandbox test stubs the container,
 * so a flag git does not have, or a pathspec that widens instead of narrows,
 * looks exactly like a passing test. Here git itself answers.
 */
const makeRepo = () => {
	const dir = mkdtempSync(`${tmpdir()}/maple-git-`)
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" })
	execFileSync("git", ["init", "--quiet", "-b", "main", dir])
	git("config", "user.email", "t@example.com")
	git("config", "user.name", "Test")
	mkdirSync(`${dir}/src/deep`, { recursive: true })
	writeFileSync(`${dir}/src/checkout.ts`, "export const checkout = 1\nthrow new Error('card declined')\n")
	writeFileSync(`${dir}/src/deep/nested.ts`, "// card declined lives here too\n")
	writeFileSync(`${dir}/src/spaced.ts`, "const before = 1\n\n\nconst after = 2\n")
	writeFileSync(`${dir}/other.txt`, "card declined outside src\n")
	writeFileSync(`${dir}/README.md`, "# shop\n")
	// git prints this name quoted in its index listing.
	writeFileSync(`${dir}/src/a"b.ts`, "export const quoted = 1\n")
	// A directory name holding a newline: one line of a listing cannot name what is under it.
	mkdirSync(`${dir}/odd\nsrc`)
	writeFileSync(`${dir}/odd\nsrc/lonely.ts`, "export const lonely = 1\n")
	// A committed symlink out of the checkout: tracked, so a tracked-file check alone
	// would let `awk` follow it.
	symlinkSync(SENTINEL, `${dir}/escape.txt`)
	git("add", "-A")
	git("commit", "--quiet", "-m", "first")
	return dir
}

/**
 * The `Sandbox` port, backed by real `git` in a real checkout instead of a
 * container. The command and arguments are exactly what the service built.
 */
const localSandbox = (repo: string, seen: string[][] = []): Layer.Layer<Sandbox> =>
	Layer.succeed(Sandbox, {
		execute: (request) =>
			Stream.unwrap(
				Effect.sync(() => {
					seen.push([request.command, ...request.args])
					const cwd = request.cwd === "/workspace" ? repo : `${repo}/${Str.slice(11)(request.cwd)}`
					let stdout = ""
					let exitCode = 0
					try {
						stdout = execFileSync(request.command, [...request.args], { cwd, encoding: "utf8" })
					} catch (error) {
						const failure = error as { status?: number; stdout?: string }
						exitCode = failure.status ?? 1
						stdout = failure.stdout ?? ""
					}
					return Stream.fromIterable([
						new SandboxStarted({
							eventVersion: 1,
							implementation: IMPLEMENTATION,
							runtime: request.runtime,
						}),
						...(stdout.length > 0
							? [
									new SandboxOutput({
										eventVersion: 1,
										implementation: IMPLEMENTATION,
										stream: "stdout" as const,
										text: stdout,
										bytes: Buffer.byteLength(stdout),
										truncated: false,
									}),
								]
							: []),
						new SandboxExited({
							eventVersion: 1,
							implementation: IMPLEMENTATION,
							exitCode,
							resourceUse: new SandboxResourceUse({
								wallTime: Duration.millis(1),
								stdoutBytes: Buffer.byteLength(stdout),
								stderrBytes: 0,
							}),
							artifacts: [],
						}),
					])
				}),
			),
	})

const overRepo = () => RepoSandboxService.layer.pipe(Layer.provide(localSandbox(makeRepo())))

describe("gitPathspec", () => {
	it("combines a directory and a glob into one pattern, because git ORs separate pathspecs", () => {
		assert.deepStrictEqual(gitPathspec("src", "**/*.ts"), [":(glob)src/**/*.ts"])
		assert.deepStrictEqual(gitPathspec("src/", "*.ts"), [":(glob)src/*.ts"])
		assert.deepStrictEqual(gitPathspec("src", undefined), ["src"])
		assert.deepStrictEqual(gitPathspec(undefined, "**/*.ts"), [":(glob)**/*.ts"])
		assert.deepStrictEqual(gitPathspec(undefined, undefined), [])
	})
})

describe("the git commands the tools build, against a real repository", () => {
	it.effect("prepares a checkout with a command that reads and prints nothing", () =>
		Effect.gen(function* () {
			{
				const seen: string[][] = []
				yield* Effect.gen(function* () {
					const service = yield* RepoSandboxService
					yield* service.prepare(ORG, { repository: "octo/shop", ref: "main" })
					assert.deepStrictEqual(seen, [["true"]])
				}).pipe(
					Effect.provide(
						RepoSandboxService.layer.pipe(Layer.provide(localSandbox(makeRepo(), seen))),
					),
				)
			}

			// greps with flags this git actually has
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.grep(
					ORG,
					{ repository: "octo/shop" },
					{ pattern: "card declined" },
				)
				// Anything above 1 is git rejecting the command itself — an unknown option
				// is 129, which is how `--max-count` shipped broken.
				assert.isAtMost(result.exitCode, 1, result.stderr)
				assert.include(result.stdout, "src/checkout.ts:2:")
			}).pipe(Effect.provide(overRepo()))

			// reads the pattern as extended regex, the dialect models write
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				// Under basic regex the bar is literal and `\(` opens a group that never closes,
				// so both of these found nothing or failed outright.
				const alternation = yield* service.grep(
					ORG,
					{ repository: "octo/shop" },
					{ pattern: "no such text|card declined" },
				)
				assert.isAtMost(alternation.exitCode, 1, alternation.stderr)
				assert.include(alternation.stdout, "src/checkout.ts:2:")
				const escaped = yield* service.grep(
					ORG,
					{ repository: "octo/shop" },
					{ pattern: "declined\\(|card" },
				)
				assert.isAtMost(escaped.exitCode, 1, escaped.stderr)
			}).pipe(Effect.provide(overRepo()))

			// narrows with a path and a glob together, rather than widening
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.grep(
					ORG,
					{ repository: "octo/shop" },
					{ pattern: "card declined", path: "src", glob: "**/*.ts" },
				)
				assert.isAtMost(result.exitCode, 1, result.stderr)
				assert.include(result.stdout, "src/checkout.ts")
				assert.include(result.stdout, "src/deep/nested.ts")
				// Matches the glob but sits outside the path: including it would mean the
				// two filters were ORed.
				assert.notInclude(result.stdout, "other.txt")
			}).pipe(Effect.provide(overRepo()))

			// exits 1 with no output when nothing matches, which is not an error
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.grep(
					ORG,
					{ repository: "octo/shop" },
					{ pattern: "nothing here" },
				)
				assert.strictEqual(result.exitCode, 1)
				assert.strictEqual(result.stdout, "")
			}).pipe(Effect.provide(overRepo()))

			// lists tracked files, and narrows them the same way
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const all = yield* service.listFiles(ORG, { repository: "octo/shop" }, {})
				assert.strictEqual(all.exitCode, 0, all.stderr)
				assert.include(all.stdout, "README.md")
				const scoped = yield* service.listFiles(
					ORG,
					{ repository: "octo/shop" },
					{ path: "src", glob: "**/*.ts" },
				)
				assert.include(scoped.stdout, "src/deep/nested.ts")
				assert.notInclude(scoped.stdout, "README.md")
			}).pipe(Effect.provide(overRepo()))

			// reads a line range and reports the file's length
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.readFile(
					ORG,
					{ repository: "octo/shop" },
					{ path: "src/checkout.ts", startLine: 2, endLine: 2 },
				)
				assert.strictEqual(result.exitCode, 0, result.stderr)
				assert.include(result.stdout, "2: throw new Error('card declined')")
				assert.include(result.stdout, "__MAPLE_TOTAL_LINES__ 2")
			}).pipe(Effect.provide(overRepo()))
		}),
	)

	it.effect("keeps blank lines, so the reported range still matches the numbering", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.readFile(
					ORG,
					{ repository: "octo/shop" },
					{ path: "src/spaced.ts", startLine: 1, endLine: 5 },
				)
				assert.strictEqual(result.exitCode, 0, result.stderr)
				assert.include(result.stdout, "2: ")
				assert.include(result.stdout, "3: ")
				assert.include(result.stdout, "4: const after = 2")
			}).pipe(Effect.provide(overRepo()))

			// refuses a path git does not track, so a symlink cannot leave the checkout
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.readFile(
					ORG,
					{ repository: "octo/shop" },
					{ path: "untracked-link", startLine: 1, endLine: 10 },
				)
				assert.notStrictEqual(result.exitCode, 0)
			}).pipe(Effect.provide(overRepo()))

			// refuses a TRACKED symlink out of the checkout, which git happily reports
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.readFile(
					ORG,
					{ repository: "octo/shop" },
					{ path: "escape.txt", startLine: 1, endLine: 10 },
				)
				assert.notStrictEqual(result.exitCode, 0)
				assert.notInclude(result.stdout, Str.trim(SENTINEL_BODY))
			}).pipe(Effect.provide(overRepo()))

			{
				// reads a file with one sandbox command, never running the path as shell
				const seen: string[][] = []
				const repo = makeRepo()
				yield* Effect.gen(function* () {
					const service = yield* RepoSandboxService
					const result = yield* service.readFile(
						ORG,
						{ repository: "octo/shop" },
						{ path: "src/checkout.ts", startLine: 1, endLine: 1 },
					)
					assert.strictEqual(result.exitCode, 0, result.stderr)
					assert.include(result.stdout, "1: export const checkout = 1")
					assert.strictEqual(seen.length, 1)
					const hostile = yield* service.readFile(
						ORG,
						{ repository: "octo/shop" },
						{ path: "src/$(touch pwned).ts", startLine: 1, endLine: 1 },
					)
					assert.strictEqual(hostile.exitCode, 1)
					assert.isFalse(existsSync(`${repo}/pwned`))
				}).pipe(
					Effect.provide(RepoSandboxService.layer.pipe(Layer.provide(localSandbox(repo, seen)))),
				)
			}

			// refuses a directory, which matches many index entries, instead of reading one
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const result = yield* service.readFile(
					ORG,
					{ repository: "octo/shop" },
					{ path: "src", startLine: 1, endLine: 10 },
				)
				assert.strictEqual(result.exitCode, 1)
				assert.notInclude(result.stdout, "export const checkout")
			}).pipe(Effect.provide(overRepo()))
		}),
	)

	it.effect("says where a missed path went wrong: same-named files, and the deepest real directory", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const miss = (path: string) =>
					service
						.readFile(ORG, { repository: "octo/shop" }, { path, startLine: 1, endLine: 10 })
						.pipe(
							Effect.map((result) => ({
								exitCode: result.exitCode,
								...missedFile(result.stdout),
							})),
						)
				// The name is right and the directory is not; the case of the name does not matter.
				assert.deepStrictEqual(yield* miss("src/deep/gone/further/Nested.ts"), {
					exitCode: 1,
					isDirectory: false,
					sameName: ["src/deep/nested.ts"],
					sameNameTotal: 1,
					nearestDirectory: "src/deep",
				})
				assert.deepStrictEqual(yield* miss("docs/readme.md"), {
					exitCode: 1,
					isDirectory: false,
					sameName: ["README.md"],
					sameNameTotal: 1,
					nearestDirectory: ".",
				})
				// The directory is right and no file has the name.
				assert.deepStrictEqual(yield* miss("src/AGENTS.md"), {
					exitCode: 1,
					isDirectory: false,
					sameName: [],
					sameNameTotal: 0,
				})
				// A name git would quote in its listing is still found as written.
				assert.deepStrictEqual(yield* miss('docs/a"b.ts'), {
					exitCode: 1,
					isDirectory: false,
					sameName: ['src/a"b.ts'],
					sameNameTotal: 1,
					nearestDirectory: ".",
				})
				// A namesake under a directory whose name holds a newline is left out, not half-named.
				assert.deepStrictEqual(yield* miss("docs/lonely.ts"), {
					exitCode: 1,
					isDirectory: false,
					sameName: [],
					sameNameTotal: 0,
					nearestDirectory: ".",
				})
				// A name with pattern characters is compared as text, not matched.
				assert.deepStrictEqual(yield* miss("src/*.ts"), {
					exitCode: 1,
					isDirectory: false,
					sameName: [],
					sameNameTotal: 0,
				})
				assert.deepStrictEqual(yield* miss("src"), {
					exitCode: 1,
					isDirectory: true,
					sameName: [],
					sameNameTotal: 0,
				})
			}).pipe(Effect.provide(overRepo()))

			// reads a file whose name git quotes, and refuses a directory holding one file
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				const read = (path: string) =>
					service.readFile(ORG, { repository: "octo/shop" }, { path, startLine: 1, endLine: 10 })
				const quoted = yield* read('src/a"b.ts')
				assert.strictEqual(quoted.exitCode, 0, quoted.stderr)
				assert.include(quoted.stdout, "1: export const quoted = 1")
				const single = yield* read("src/deep")
				assert.strictEqual(single.exitCode, 1)
				assert.notInclude(single.stdout, "card declined")
			}).pipe(Effect.provide(overRepo()))

			// refuses an absolute or traversing path at the service, not only at the tools
			yield* Effect.gen(function* () {
				const service = yield* RepoSandboxService
				for (const path of ["/etc", "../outside", "src/../../outside"]) {
					const failure = yield* service
						.listFiles(ORG, { repository: "octo/shop" }, { path })
						.pipe(Effect.flip)
					assert.strictEqual(failure._tag, "@maple/backend/sandbox/SandboxUnsupportedRequestError")
				}
				const cwdFailure = yield* service
					.exec(ORG, { repository: "octo/shop" }, { command: "true", args: [], cwd: "/etc" })
					.pipe(Effect.flip)
				assert.strictEqual(cwdFailure._tag, "@maple/backend/sandbox/SandboxUnsupportedRequestError")
			}).pipe(Effect.provide(overRepo()))
		}),
	)
})

/** A sandbox answering every command with one stdout fragment. */
const answering = (output: { readonly text: string; readonly bytes: number; readonly truncated: boolean }) =>
	Layer.succeed(Sandbox, {
		execute: (request) =>
			Stream.fromIterable([
				new SandboxStarted({
					eventVersion: 1,
					implementation: IMPLEMENTATION,
					runtime: request.runtime,
				}),
				new SandboxOutput({
					eventVersion: 1,
					implementation: IMPLEMENTATION,
					stream: "stdout",
					...output,
				}),
				new SandboxExited({
					eventVersion: 1,
					implementation: IMPLEMENTATION,
					exitCode: 0,
					resourceUse: new SandboxResourceUse({
						wallTime: Duration.millis(1),
						stdoutBytes: output.bytes,
						stderrBytes: 0,
					}),
					artifacts: [],
				}),
			]),
	})

describe("output the sandbox cut", () => {
	const exec = Effect.gen(function* () {
		const service = yield* RepoSandboxService
		return yield* service.exec(
			ORG,
			{ repository: "octo/shop", ref: "main" },
			{ command: "cat", args: ["a.bin"] },
		)
	})

	it.effect("is reported cut when the sandbox says so, though its lossy text re-encodes larger", () =>
		Effect.gen(function* () {
			// 100 invalid bytes kept of 200 decode to 100 U+FFFD, which re-encode to 300 bytes.
			const result = yield* exec.pipe(
				Effect.provide(
					RepoSandboxService.layer.pipe(
						Layer.provide(
							answering({ text: Str.repeat(100)("\uFFFD"), bytes: 200, truncated: true }),
						),
					),
				),
			)
			assert.isTrue(result.truncated)
		}),
	)

	it.effect("is reported whole when the sandbox kept every byte", () =>
		Effect.gen(function* () {
			const result = yield* exec.pipe(
				Effect.provide(
					RepoSandboxService.layer.pipe(
						Layer.provide(answering({ text: "abc", bytes: 3, truncated: false })),
					),
				),
			)
			assert.isFalse(result.truncated)
		}),
	)
})
