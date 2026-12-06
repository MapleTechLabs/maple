import { Effect, Ref, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	auditToolHandlers,
	MAX_READ_LINES,
	normalizePath,
	SourceReadError,
	type SourceReaderApi,
} from "./source"

const TRACKED = ["src/a.ts", "src/b.ts", "lib/gone.ts", "tools/x/gone.ts"]

const calls: Array<{ readonly tool: string; readonly args: ReadonlyArray<unknown> }> = []
const fake: SourceReaderApi = {
	readFile: (path, start, end) =>
		Effect.suspend(() => {
			calls.push({ tool: "read", args: [path, start, end] })
			return TRACKED.includes(path)
				? Effect.succeed({ text: "1\tline", truncated: false })
				: Effect.fail(new SourceReadError({ message: `cannot read ${path}: not a tracked file` }))
		}),
	grep: (pattern) =>
		pattern === "("
			? Effect.fail(new SourceReadError({ message: "grep failed: unbalanced (" }))
			: Effect.succeed({ text: "a.ts:1:x", truncated: true }),
	listFiles: (path) =>
		Effect.sync(() => {
			calls.push({ tool: "list", args: [path] })
			return { text: "", truncated: false }
		}),
	log: (path) =>
		Effect.sync(() => {
			calls.push({ tool: "log", args: [path] })
			return { text: "abc fix", truncated: false }
		}),
	nearby: (path, basename) =>
		Effect.sync(() => {
			calls.push({ tool: "nearby", args: [path, basename] })
			const text = Arr.join(
				Arr.filter(
					TRACKED,
					(file) => Str.startsWith(`${path}/`)(file) || Str.endsWith(`/${basename}`)(file),
				),
				"\n",
			)
			return { text, truncated: false }
		}),
}
const { handlers } = auditToolHandlers(fake, "record")
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect))
const failureOf = <A, E extends { readonly message: string }>(
	result: Awaited<ReturnType<typeof run<A, E>>>,
) => (result._tag === "Failure" ? result.failure.message : undefined)

describe("audit tool handlers", () => {
	it("caps one read at the line limit", async () => {
		calls.length = 0
		await run(handlers.read_file({ path: "src/a.ts", start_line: 10, end_line: 5_000 }))
		expect(calls[0]?.args).toEqual(["src/a.ts", 10, 10 + MAX_READ_LINES - 1])
	})

	it("reads the whole repository when the path is the root", async () => {
		calls.length = 0
		await run(handlers.list_files({ path: "." }))
		await run(handlers.git_log({ path: "./" }))
		expect(Arr.map(calls, (c) => c.args[0])).toEqual([undefined, undefined])
	})

	it("tells the model when output was cut and when a read found nothing", async () => {
		const grep = await run(handlers.grep({ pattern: "x" }))
		const list = await run(handlers.list_files({ path: "src" }))
		expect(Arr.map([grep, list], (r) => (r._tag === "Success" ? r.success : undefined))).toEqual([
			"a.ts:1:x\n[output truncated: narrow the path or pattern]",
			"(no output)",
		])
	})

	it("returns a read failure to the model as a message", async () => {
		const result = await run(handlers.grep({ pattern: "(" }))
		expect(failureOf(result)).toBe("grep failed: unbalanced (")
	})

	it("counts every tool call for the host", async () => {
		const counted = await Effect.runPromise(
			Effect.gen(function* () {
				const n = yield* Ref.make(0)
				const tools = auditToolHandlers(
					fake,
					"record",
					Ref.update(n, (x) => x + 1),
				).handlers
				yield* Effect.result(tools.read_file({ path: "src/a.ts" }))
				yield* Effect.result(tools.grep({ pattern: "x" }))
				yield* Effect.result(tools.list_files({ path: "." }))
				yield* Effect.result(tools.git_log({ path: "." }))
				return yield* Ref.get(n)
			}),
		)
		expect(counted).toBe(4)
	})

	it("refuses identical repeated calls after the doom-loop limit without hitting the reader", async () => {
		let readCount = 0
		const countingSource: SourceReaderApi = {
			...fake,
			readFile: (path, start, end) =>
				Effect.suspend(() => {
					readCount += 1
					return fake.readFile(path, start, end)
				}),
		}
		const tools = auditToolHandlers(countingSource, "record").handlers
		const first = await run(tools.read_file({ path: "src/a.ts", start_line: 1, end_line: 10 }))
		const second = await run(tools.read_file({ path: "src/a.ts", start_line: 1, end_line: 10 }))
		const third = await run(tools.read_file({ path: "src/a.ts", start_line: 1, end_line: 10 }))
		const fourth = await run(tools.read_file({ path: "src/a.ts", start_line: 1, end_line: 10 }))
		const different = await run(tools.read_file({ path: "src/a.ts", start_line: 11, end_line: 20 }))
		expect(first._tag).toBe("Success")
		expect(second._tag).toBe("Success")
		expect(third._tag).toBe("Success")
		expect(failureOf(fourth)).toContain("already been called 3 times")
		expect(different._tag).toBe("Success")
		expect(readCount).toBe(4)
	})
})

describe("normalizePath", () => {
	it("reads ./, leading slashes, backslashes and inner .. as the same repository path", () => {
		expect(
			Arr.map(["./src/a.ts", "/src/a.ts", "src\\a.ts", "src/x/../a.ts", "src//./a.ts"], normalizePath),
		).toEqual(["src/a.ts", "src/a.ts", "src/a.ts", "src/a.ts", "src/a.ts"])
		expect(Arr.map(["../etc/passwd", "src/../../x", "./", "/"], normalizePath)).toEqual([
			undefined,
			undefined,
			"",
			"",
		])
	})
})

describe("read_file on a path that missed", () => {
	it("reads a path the model spelled with ./ or backslashes", async () => {
		const result = await run(handlers.read_file({ path: ".\\src\\a.ts" }))
		expect(result._tag === "Success" ? result.success : undefined).toBe("1\tline")
	})

	it("refuses a path that climbs out of the repository without reading it", async () => {
		calls.length = 0
		const result = await run(handlers.read_file({ path: "src/../../etc/passwd" }))
		expect(failureOf(result)).toContain("leaves the repository")
		expect(calls).toEqual([])
	})

	it("answers a missing file with tracked files of the same name", async () => {
		const result = await run(handlers.read_file({ path: "packages/api/gone.ts" }))
		const message = failureOf(result) ?? ""
		expect(message).toContain("lib/gone.ts")
		expect(message).toContain("tools/x/gone.ts")
	})

	it("answers a directory with its listing", async () => {
		const result = await run(handlers.read_file({ path: "src/" }))
		const listing = result._tag === "Success" ? result.success : ""
		expect(listing).toContain("src is a directory")
		expect(Str.split("\n")(listing).slice(1)).toEqual(["src/a.ts", "src/b.ts"])
	})

	it("answers a skill reference file as method text, without listing the repository", async () => {
		calls.length = 0
		const result = await run(handlers.read_file({ path: "packages/ai/../skill/RECURSION.md" }))
		expect(failureOf(result)).toContain("RECURSION.md is the audit's own method text")
		expect(Arr.map(calls, (c) => c.tool)).toEqual(["read"])
	})
})
