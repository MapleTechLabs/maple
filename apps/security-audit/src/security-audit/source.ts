/**
 * Read-only source access for audit agents. `SourceReader` is the port: the local runner answers
 * it with git over a clone, a deployed run with the repository sandbox. Every tool reads the one
 * commit the run is pinned to, and every answer is bounded so a single call cannot fill a context.
 */
import { SKILL_REFERENCE_FILES } from "@maple/security-audit"
import {
	Number as Num,
	Context,
	Effect,
	MutableHashMap,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { Tool, Toolkit } from "effect/ai"
import { type GenAiContent, toolHandlersWithContent } from "@maple/ai-platform/genai-spans"

/** What the model sees from one read: the text, cut at the bound, and whether it was cut. */
export interface SourceOutput {
	readonly text: string
	readonly truncated: boolean
}

export class SourceReadError extends Schema.TaggedError<SourceReadError>()(
	"@maple/ai/security-audit/SourceReadError",
	{
		message: Schema.String,
	},
) {}

export interface SourceReaderApi {
	readonly readFile: (
		path: string,
		startLine: number,
		endLine: number,
	) => Effect.Effect<SourceOutput, SourceReadError>
	/** Extended regular expression over tracked files, `path:line:text` per match. */
	readonly grep: (pattern: string, path: string | undefined) => Effect.Effect<SourceOutput, SourceReadError>
	readonly listFiles: (path: string | undefined) => Effect.Effect<SourceOutput, SourceReadError>
	/** Commit history touching a path: reverted fixes and removed secrets live here. */
	readonly log: (path: string | undefined) => Effect.Effect<SourceOutput, SourceReadError>
	/**
	 * One listing for a read that missed: tracked files under `path`, plus every tracked file named
	 * `basename` anywhere in the repository.
	 */
	readonly nearby: (path: string, basename: string) => Effect.Effect<SourceOutput, SourceReadError>
}

export class SourceReader extends Context.Service<SourceReader, SourceReaderApi>()(
	"@maple/ai/security-audit/SourceReader",
) {}

/** Lines one `read_file` call may return. */
export const MAX_READ_LINES = 400

export const ToolFailure = Schema.Struct({ message: Schema.String })

const readFileTool = Tool.make("read_file", {
	description: `Read lines of a tracked file at the audited commit, numbered. At most ${MAX_READ_LINES} lines per call.`,
	parameters: Schema.Struct({
		path: Schema.String.annotate({ description: "Repository-relative path" }),
		start_line: Schema.optional(Schema.Number).annotate({
			description: "First line, 1-based (default 1)",
		}),
		end_line: Schema.optional(Schema.Number).annotate({ description: "Last line, inclusive" }),
	}),
	success: Schema.String,
	failure: ToolFailure,
	failureMode: "return",
})

const grepTool = Tool.make("grep", {
	description:
		"Search tracked files at the audited commit with an extended regular expression. Answers path:line:text per match, bounded.",
	parameters: Schema.Struct({
		pattern: Schema.String.annotate({ description: "Extended regular expression (git grep -E)" }),
		path: Schema.optional(Schema.String).annotate({
			description: "Limit to this repository-relative directory or file",
		}),
	}),
	success: Schema.String,
	failure: ToolFailure,
	failureMode: "return",
})

// Every tool takes a required argument: a call with no arguments at all streams from Anthropic models
// without its parameter end, which the engine rejects as a protocol error (seen 2026-10-23).
const listFilesTool = Tool.make("list_files", {
	description: "List tracked files at the audited commit under a directory.",
	parameters: Schema.Struct({
		path: Schema.String.annotate({
			description: 'Repository-relative directory; "." for the whole repository',
		}),
	}),
	success: Schema.String,
	failure: ToolFailure,
	failureMode: "return",
})

const gitLogTool = Tool.make("git_log", {
	description:
		"Recent commits touching a path, newest first, with their messages: reverted fixes and removed secrets show here.",
	parameters: Schema.Struct({
		path: Schema.String.annotate({
			description: 'Repository-relative path; "." for the whole repository',
		}),
	}),
	success: Schema.String,
	failure: ToolFailure,
	failureMode: "return",
})

export const AUDIT_TOOLKIT = Toolkit.make(readFileTool, grepTool, listFilesTool, gitLogTool)

/** How every prompt tells agents to read the target. */
export const AUDIT_TOOL_GUIDANCE =
	"Read the target only through these tools, which read the audited commit: read_file (numbered lines), grep (extended regex, path:line:text), list_files, git_log. Batch independent reads in one turn. They never execute target code and have no network."

const render = (output: SourceOutput) =>
	output.truncated
		? `${output.text}\n[output truncated: narrow the path or pattern]`
		: output.text || "(no output)"

/** What a tool answers the model when it cannot: `failureMode: "return"` hands it this message. */
export type ToolFailure = typeof ToolFailure.Type

const answer = (effect: Effect.Effect<SourceOutput, SourceReadError>) =>
	effect.pipe(
		Effect.mapBoth({
			onSuccess: render,
			onFailure: (error): ToolFailure => ({ message: error.message }),
		}),
	)

/**
 * A model's path as a repository-relative one: a leading `./` or `/` and backslashes are spelling,
 * `..` resolves lexically. "" is the root; undefined when the path climbs out of it.
 */
export const normalizePath = (raw: string): string | undefined => {
	const resolved = Arr.reduce<string, ReadonlyArray<string> | undefined>(
		Arr.filter(
			Str.split("/")(Str.replaceAll("\\", "/")(Str.trim(raw))),
			(part) => part !== "" && part !== ".",
		),
		[],
		(parts, part) =>
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(parts), (parts) =>
					part !== ".." ? [...parts, part] : parts.length === 0 ? undefined : parts.slice(0, -1),
				),
			),
	)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(resolved), (resolved) => Arr.join(resolved, "/")),
	)
}

const resolvePath = (raw: string): Effect.Effect<string, ToolFailure> => {
	const path = normalizePath(raw)
	return path === undefined
		? Effect.fail({ message: `${raw} leaves the repository; paths are relative to its root` })
		: Effect.succeed(path)
}

/** An optional path tool argument; the root is no path at all. */
const scopePath = (raw: string | undefined) =>
	raw === undefined
		? Effect.undefined
		: Effect.map(resolvePath(raw), (path) => (path === "" ? undefined : path))

/** Paths a missed read suggests, at most. */
const MAX_SUGGESTIONS = 10
/** Lines of a directory listing a read of the directory answers with. */
const MAX_LISTING = 200

const listing = (path: string, files: ReadonlyArray<string>, truncated: boolean) =>
	Arr.join(
		[
			`${path} is a directory. Tracked files under it:`,
			...files.slice(0, MAX_LISTING),
			...(files.length > MAX_LISTING || truncated
				? ["[listing truncated: list_files a subdirectory]"]
				: []),
		],
		"\n",
	)

/**
 * A read that failed, answered with what the model can do next: a directory's listing, a note that
 * a skill file is method text, or tracked files sharing the name. One listing call at most.
 */
const missedRead = (source: SourceReaderApi, path: string, error: SourceReadError) =>
	Effect.gen(function* () {
		const basename = Arr.lastNonEmpty(Str.split("/")(path))
		if (SKILL_REFERENCE_FILES.has(basename))
			return yield* Effect.fail<ToolFailure>({
				message: `${path} is not a file of this repository: ${basename} is the audit's own method text, and what you need from it is already in your prompt. Read the target's files instead.`,
			})
		const found = yield* Effect.result(source.nearby(path, basename))
		if (found._tag === "Failure") return yield* Effect.fail<ToolFailure>({ message: error.message })
		const files = Arr.filter(Str.split("\n")(found.success.text), (line) => line !== "")
		const under = Arr.filter(files, (file) => Str.startsWith(`${path}/`)(file))
		if (under.length > 0) return listing(path, under, found.success.truncated)
		const named = Arr.filter(
			files,
			(file) => file === basename || Str.endsWith(`/${basename}`)(file),
		).slice(0, MAX_SUGGESTIONS)
		return yield* Effect.fail<ToolFailure>({
			message: Arr.join(
				[
					error.message,
					named.length === 0
						? `No tracked file is named ${basename}. Use list_files on a parent directory to see what exists.`
						: `Tracked files with the same name:\n${Arr.join(named, "\n")}`,
				],
				"\n",
			),
		})
	})

/**
 * How many times one agent invocation may dispatch the identical tool call before refusing it.
 * Matches `IDENTICAL_CALL_LIMIT` in `mcp/tools/llm-tools.ts` so a stuck audit agent receives a
 * returned tool failure (and eventually trips `repeatedFailureLimit`) instead of looping forever.
 */
export const IDENTICAL_CALL_LIMIT = 3

interface CallKey {
	readonly tool: string
	readonly params: unknown
}

/**
 * Per-invocation identical-call doom-loop guard. Keyed structurally on `(tool, params)` via
 * Effect's `Equal`/`Hash` so changing any argument starts a fresh count, while byte-identical
 * repeats fail after `IDENTICAL_CALL_LIMIT` dispatches.
 */
export const makeCallGuard = () => {
	const dispatched = MutableHashMap.empty<CallKey, number>()
	return <A>(
		tool: string,
		params: unknown,
		run: Effect.Effect<A, ToolFailure>,
	): Effect.Effect<A, ToolFailure> =>
		Effect.suspend(() => {
			const key: CallKey = { tool, params }
			const seen = Num.increment(Option.getOrElse(MutableHashMap.get(dispatched, key), () => 0))
			MutableHashMap.set(dispatched, key, seen)
			if (seen > IDENTICAL_CALL_LIMIT) {
				return Effect.fail<ToolFailure>({
					message:
						`${tool} has already been called ${IDENTICAL_CALL_LIMIT} times with these ` +
						"exact arguments in this audit. Read the result you already have, or call it differently.",
				})
			}
			return run
		})
}

/**
 * The read tools' handlers over the `SourceReader` the run provides. `onCall` runs once per tool
 * call, so the host can tell an agent that read the repository from one that never did.
 */
export const sourceHandlers = (source: SourceReaderApi, onCall: Effect.Effect<void> = Effect.void) => {
	const guard = makeCallGuard()
	return AUDIT_TOOLKIT.of({
		read_file: (params) =>
			guard(
				"read_file",
				params,
				Effect.gen(function* () {
					const { path, start_line, end_line } = params
					yield* onCall
					const resolved = yield* resolvePath(path)
					if (resolved === "") return yield* answer(source.listFiles(undefined))
					const start = Num.ReducerMax.combine(1, Math.floor(start_line ?? 1))
					const end = Num.ReducerMin.combine(
						Math.floor(end_line ?? Num.decrement(Num.sum(start, MAX_READ_LINES))),
						Num.decrement(Num.sum(start, MAX_READ_LINES)),
					)
					const read = yield* Effect.result(
						source.readFile(resolved, start, Num.ReducerMax.combine(start, end)),
					)
					return read._tag === "Success"
						? render(read.success)
						: yield* missedRead(source, resolved, read.failure)
				}),
			),
		grep: (params) =>
			guard(
				"grep",
				params,
				Effect.andThen(
					onCall,
					Effect.flatMap(scopePath(params.path), (scope) =>
						answer(source.grep(params.pattern, scope)),
					),
				),
			),
		list_files: (params) =>
			guard(
				"list_files",
				params,
				Effect.andThen(
					onCall,
					Effect.flatMap(scopePath(params.path), (scope) => answer(source.listFiles(scope))),
				),
			),
		git_log: (params) =>
			guard(
				"git_log",
				params,
				Effect.andThen(
					onCall,
					Effect.flatMap(scopePath(params.path), (scope) => answer(source.log(scope))),
				),
			),
	})
}

/** The read-only toolkit's handlers, as every role without execution gets them. */
export const auditToolHandlers = (
	source: SourceReaderApi,
	content: GenAiContent,
	onCall: Effect.Effect<void> = Effect.void,
) => toolHandlersWithContent(AUDIT_TOOLKIT, sourceHandlers(source, onCall), content)
