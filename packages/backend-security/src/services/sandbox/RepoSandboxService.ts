/**
 * What the agents' sandbox tools call: grep, list, read and run, each phrased
 * as one bounded `SandboxRequest` over a repository mount and drained through
 * @yielded/agent's `Sandbox` port. The service knows the commands; the port
 * knows the container.
 */
import type { OrgId } from "@maple/domain/http"
import { SANDBOX_COMMAND_ENV_NAMES } from "@maple/domain/sandbox"
import {
	Sandbox,
	SandboxEnvironment,
	SandboxLimits,
	SandboxRequest,
	SandboxUnsupportedRequestError,
	type SandboxError,
	type SandboxEvent,
} from "@maple/backend-security/sandbox/contract"
import {
	Number as Num,
	Context,
	Duration,
	Effect,
	Layer,
	Stream,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import {
	NETWORK_DISABLED,
	REPO_MOUNT_TARGET,
	REPO_SANDBOX_IMPLEMENTATION,
	REPO_SANDBOX_RUNTIME,
	repoMount,
} from "./repo-mount"

/** Under the tool-output cap (50 KiB), so a full answer is never truncated a second time downstream. */
export const SANDBOX_MAX_OUTPUT_BYTES = Num.multiply(48, 1024)
export const SANDBOX_DEFAULT_TIMEOUT_SECONDS = 30
export const SANDBOX_MAX_TIMEOUT_SECONDS = 120
/** A scanner's report (`report`) may run this long and print this much: one machine-read JSON report. */
export const SANDBOX_REPORT_MAX_TIMEOUT_SECONDS = 600
export const SANDBOX_REPORT_MAX_OUTPUT_BYTES = Num.multiply(Num.multiply(8, 1024), 1024)
/**
 * Cloudflare's sandbox image ships git but not ripgrep, and the checkout is a
 * real clone — so `git grep` and `git ls-files` are both what is available and
 * what already understands the repository: tracked files only, no `.git`
 * internals, and none of the build output `.gitignore` excludes.
 */
const GIT_COMMON = ["--no-optional-locks", "-c", "core.quotePath=false"]

/**
 * One pathspec from a directory and a glob.
 *
 * Git ORs multiple pathspecs, so passing a directory and a glob separately
 * *widens* the search: it returns every file the glob matches anywhere in the
 * repository, plus everything under the directory. The tools present the two as
 * filters, so they are combined into a single pattern instead.
 */
export const gitPathspec = (path: string | undefined, glob: string | undefined): ReadonlyArray<string> => {
	const dir = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(path), (path) => Str.replace(/\/+$/, "")(path)),
	)
	if (glob === undefined) return dir === undefined ? [] : [dir]
	return [`:(glob)${dir === undefined ? glob : `${dir}/${glob}`}`]
}

/**
 * A repository-relative path, checked again here rather than only at the tools.
 *
 * The tools are the only callers today, but this is the boundary that turns a
 * path into a git pathspec and an `awk` argument, so it is the one that has to
 * hold when a second caller arrives.
 */
const rejectUnsafePath = (label: string, value: string | undefined) =>
	value !== undefined &&
	(Str.startsWith("/")(value) ||
		Str.split("/")(value).includes("..") ||
		// oxlint-disable-next-line no-control-regex
		/[\u0000-\u001f]/.test(value))
		? Effect.fail(
				new SandboxUnsupportedRequestError({
					implementation: REPO_SANDBOX_IMPLEMENTATION,
					feature: "mounts",
					message: `${label} must be a repository-relative path inside the checkout`,
				}),
			)
		: Effect.void

/** Numbers the requested lines and reports the total, so a truncated read can say how far it is from the end. */
const READ_FILE_PROGRAM = `NR>=s && NR<=e { printf "%d: %s\\n", NR, $0 } END { printf "__MAPLE_TOTAL_LINES__ %d\\n", NR }`

const IS_DIRECTORY_MARKER = "__MAPLE_IS_DIRECTORY__"
const NEAREST_DIRECTORY_MARKER = "__MAPLE_NEAREST_DIR__"
const SAME_NAME_MARKER = "__MAPLE_SAME_NAME__"
const SAME_NAME_TOTAL_MARKER = "__MAPLE_SAME_NAME_TOTAL__"
/** Tracked files a missed read names, so the answer stays one short message. */
const SAME_NAME_LIMIT = 8

/**
 * Over `git ls-files`: the tracked files whose name is the missed one's, whatever its case. A path
 * holding a newline arrives marked with `\\001` and is skipped: a line cannot name it.
 */
const SAME_NAME_PROGRAM = `BEGIN { want = tolower(ENVIRON["MAPLE_NAME"]) } index($0, "\\001") == 0 && tolower($NF) == want { if (++n <= ${SAME_NAME_LIMIT}) printf "${SAME_NAME_MARKER} %s\\n", $0 } END { printf "${SAME_NAME_TOTAL_MARKER} %d\\n", n }`

/**
 * `read_file` as one sandbox command over positional arguments: $1 path, $2 and $3 the line
 * bounds, $4 the awk program, $5 the awk program for a miss. A directory is refused by `-d`, not
 * by comparing git's printed path, which git quotes for names with `"` or `\`. The mode must be a
 * regular file's: a committed symlink is tracked too, and `awk` would follow it out. The `./`
 * anchor stops a leading `-`. A miss (exit 1) says on stdout where the path went wrong.
 */
const READ_FILE_SCRIPT = Arr.join(
	[
		`entry=$(git ${Arr.join(GIT_COMMON, " ")} ls-files --stage -- ":(literal)$1") || exit 2`,
		`if [ -z "$entry" ] || [ -d "./$1" ]; then`,
		`  printf "'%s' is not a tracked file at this commit\\n" "$1" >&2`,
		`  if [ -d "./$1" ]; then printf "${IS_DIRECTORY_MARKER}\\n"; exit 1; fi`,
		// Where the path stops existing: the deepest ancestor directory that is there.
		`  parent=.; case "$1" in */*) parent=\${1%/*} ;; esac`,
		`  dir=$parent`,
		`  while [ "$dir" != . ] && [ ! -d "./$dir" ]; do case "$dir" in */*) dir=\${dir%/*} ;; *) dir=. ;; esac; done`,
		`  [ "$dir" = "$parent" ] || printf "${NEAREST_DIRECTORY_MARKER} %s\\n" "$dir"`,
		// The name through the environment, not `-v`, which would read its backslashes as escapes.
		// `-z` lists names as they are: without it git quotes one holding `"` or a backslash. Records
		// become lines, and a newline inside a name becomes `\\001` so it cannot pass for a record.
		`  git ${Arr.join(GIT_COMMON, " ")} ls-files -z | tr '\\n\\0' '\\001\\n' | MAPLE_NAME="\${1##*/}" awk -F/ "$5"`,
		`  exit 1`,
		`fi`,
		`case "\${entry%% *}" in`,
		`100644|100755) exec awk -v s="$2" -v e="$3" "$4" "./$1" ;;`,
		`*) printf "'%s' is not a regular file in the repository\\n" "$1" >&2; exit 3 ;;`,
		"esac",
	],
	"\n",
)

/** What a `readFile` that exited 1 found in place of the file. */
export interface MissedFile {
	/** The path is a directory. */
	readonly isDirectory: boolean
	/** Tracked files with the same name, the first few. */
	readonly sameName: ReadonlyArray<string>
	/** How many tracked files have that name. */
	readonly sameNameTotal: number
	/** Set when the path's own directory does not exist: the deepest one that does, `.` for the root. */
	readonly nearestDirectory?: string
}

const afterMarker = (lines: ReadonlyArray<string>, marker: string): ReadonlyArray<string> =>
	Arr.flatMap(lines, (line) =>
		Str.startsWith(`${marker} `)(line) ? [Str.slice(Num.increment(marker.length))(line)] : [],
	)

/** Reads the stdout of a `readFile` that exited 1; undefined when it carries no account of the miss. */
export const missedFile = (stdout: string): MissedFile | undefined => {
	const lines = Str.split("\n")(stdout)
	const isDirectory = lines.includes(IS_DIRECTORY_MARKER)
	const total = afterMarker(lines, SAME_NAME_TOTAL_MARKER)[0]
	if (!isDirectory && total === undefined) return undefined
	const nearestDirectory = afterMarker(lines, NEAREST_DIRECTORY_MARKER)[0]
	return {
		isDirectory,
		sameName: afterMarker(lines, SAME_NAME_MARKER),
		sameNameTotal: total === undefined ? 0 : Number(total),
		...Option.match(Option.fromUndefinedOr(nearestDirectory), {
			onNone: () => undefined,
			onSome: (nearestDirectory) => ({ nearestDirectory }),
		}),
	}
}

export interface SandboxCommandResult {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
	readonly wallTimeMs: number
	/** The container cut the stream at the output bound; this is its prefix. */
	readonly truncated: boolean
}

export interface RepositoryTarget {
	readonly repository: string
	readonly ref?: string | undefined
}

export interface GrepOptions {
	readonly pattern: string
	readonly path?: string | undefined
	readonly glob?: string | undefined
	readonly caseSensitive?: boolean | undefined
	readonly contextLines?: number | undefined
}

export interface ReadFileOptions {
	readonly path: string
	readonly startLine: number
	readonly endLine: number
}

export interface ExecOptions {
	readonly command: string
	readonly args: ReadonlyArray<string>
	readonly cwd?: string | undefined
	readonly timeoutSeconds?: number | undefined
}

export interface ReportOptions {
	readonly command: string
	readonly args: ReadonlyArray<string>
	readonly timeoutSeconds: number
	readonly maxOutputBytes: number
}

export interface RepoSandboxServiceApi {
	readonly grep: (
		orgId: OrgId,
		target: RepositoryTarget,
		options: GrepOptions,
	) => Effect.Effect<SandboxCommandResult, SandboxError>
	readonly listFiles: (
		orgId: OrgId,
		target: RepositoryTarget,
		options: { readonly path?: string | undefined; readonly glob?: string | undefined },
	) => Effect.Effect<SandboxCommandResult, SandboxError>
	readonly readFile: (
		orgId: OrgId,
		target: RepositoryTarget,
		options: ReadFileOptions,
	) => Effect.Effect<SandboxCommandResult, SandboxError>
	readonly exec: (
		orgId: OrgId,
		target: RepositoryTarget,
		options: ExecOptions,
	) => Effect.Effect<SandboxCommandResult, SandboxError>
	/**
	 * A scanner run whose stdout is a report for code, not a model: longer and larger bounds than
	 * `exec`, the same posture (unprivileged, read-only checkout, no network).
	 */
	readonly report: (
		orgId: OrgId,
		target: RepositoryTarget,
		options: ReportOptions,
	) => Effect.Effect<SandboxCommandResult, SandboxError>
	/**
	 * Check the commit out ahead of the first tool that needs it. Succeeds once the checkout is
	 * ready; a clone still running when the wait ends carries on in the container regardless.
	 */
	readonly prepare: (orgId: OrgId, target: RepositoryTarget) => Effect.Effect<void, SandboxError>
}

const limits = (timeoutSeconds: number, maxOutputBytes: number = SANDBOX_MAX_OUTPUT_BYTES) =>
	new SandboxLimits({
		maxOutputBytes,
		maxWallTime: Duration.seconds(timeoutSeconds),
	})

const environment = new SandboxEnvironment({ allow: SANDBOX_COMMAND_ENV_NAMES })

/** A workspace-relative path as the contract's absolute cwd/argument. */
const inWorkspace = (relative: string | undefined): string =>
	relative === undefined || relative === "" || relative === "."
		? REPO_MOUNT_TARGET
		: `${REPO_MOUNT_TARGET}/${Str.replace(/^\/+/, "")(relative)}`

/** Fold the event stream into what a tool renders. Non-zero exits are results, not failures: `git grep` exits 1 on no match. */
const drain = (
	events: Stream.Stream<SandboxEvent, SandboxError>,
): Effect.Effect<SandboxCommandResult, SandboxError> =>
	Stream.runFold(
		events,
		(): SandboxCommandResult => ({
			exitCode: 0,
			stdout: "",
			stderr: "",
			wallTimeMs: 0,
			truncated: false,
		}),
		(result, event): SandboxCommandResult => {
			switch (event._tag) {
				case "SandboxStarted":
					return result
				case "SandboxOutput": {
					const truncated = result.truncated || event.truncated
					return event.stream === "stdout"
						? { ...result, stdout: `${result.stdout}${event.text}`, truncated }
						: { ...result, stderr: `${result.stderr}${event.text}`, truncated }
				}
				case "SandboxExited":
					return {
						...result,
						exitCode: event.exitCode,
						wallTimeMs: Duration.toMillis(event.resourceUse.wallTime),
					}
			}
		},
	)

export class RepoSandboxService extends Context.Service<RepoSandboxService, RepoSandboxServiceApi>()(
	"@maple/backend/services/sandbox/RepoSandboxService",
	{
		make: Effect.gen(function* () {
			const sandbox = yield* Sandbox

			const run = (
				orgId: OrgId,
				target: RepositoryTarget,
				command: string,
				args: ReadonlyArray<string>,
				cwd: string | undefined,
				timeoutSeconds: number,
				maxOutputBytes?: number,
			) =>
				drain(
					sandbox.execute(
						new SandboxRequest({
							runtime: REPO_SANDBOX_RUNTIME,
							command,
							args,
							cwd: inWorkspace(cwd),
							environment,
							mounts: [repoMount({ orgId, repository: target.repository, ref: target.ref })],
							network: NETWORK_DISABLED,
							limits: limits(timeoutSeconds, maxOutputBytes),
							secretHandles: [],
							artifactRules: [],
						}),
					),
				)

			const grep: RepoSandboxServiceApi["grep"] = Effect.fn("RepoSandboxService.grep")(
				function* (orgId, target, options) {
					yield* rejectUnsafePath("path", options.path)
					const args = [
						...GIT_COMMON,
						"grep",
						"--line-number",
						"--no-color",
						// Binary hits are noise in a source search, and their bytes still
						// count against the output bound.
						// `git grep` gained --max-count after the version this image ships,
						// so per-file capping is not available; the output bound and the
						// tool's own line cap are what keep a result readable.
						"-I",
						// Extended regex: models write `a|b` and `\(`, which basic regex reads as
						// a literal bar and an unbalanced group.
						"--extended-regexp",
						...(options.caseSensitive === false ? ["--ignore-case"] : []),
						...(options.contextLines !== undefined && options.contextLines > 0
							? ["--context", String(options.contextLines)]
							: []),
						"-e",
						options.pattern,
						// Everything past `--` is a pathspec, so a pattern that starts with a
						// dash can never be read as an option.
						"--",
						...gitPathspec(options.path, options.glob),
					]
					return yield* run(orgId, target, "git", args, undefined, SANDBOX_DEFAULT_TIMEOUT_SECONDS)
				},
			)

			const listFiles: RepoSandboxServiceApi["listFiles"] = Effect.fn("RepoSandboxService.listFiles")(
				function* (orgId, target, options) {
					yield* rejectUnsafePath("path", options.path)
					const args = [
						...GIT_COMMON,
						"ls-files",
						"--cached",
						"--",
						...gitPathspec(options.path, options.glob),
					]
					return yield* run(orgId, target, "git", args, undefined, SANDBOX_DEFAULT_TIMEOUT_SECONDS)
				},
			)

			const readFile: RepoSandboxServiceApi["readFile"] = Effect.fn("RepoSandboxService.readFile")(
				function* (orgId, target, options) {
					yield* rejectUnsafePath("path", options.path)
					// One command: the path and bounds are positional arguments, never part of the script.
					const args = [
						"-c",
						READ_FILE_SCRIPT,
						"sh",
						options.path,
						String(options.startLine),
						String(options.endLine),
						READ_FILE_PROGRAM,
						SAME_NAME_PROGRAM,
					]
					return yield* run(orgId, target, "sh", args, undefined, SANDBOX_DEFAULT_TIMEOUT_SECONDS)
				},
			)

			const exec: RepoSandboxServiceApi["exec"] = Effect.fn("RepoSandboxService.exec")(
				function* (orgId, target, options) {
					yield* rejectUnsafePath("cwd", options.cwd)
					const timeout = Num.ReducerMin.combine(
						SANDBOX_MAX_TIMEOUT_SECONDS,
						Num.ReducerMax.combine(1, options.timeoutSeconds ?? SANDBOX_DEFAULT_TIMEOUT_SECONDS),
					)
					return yield* run(orgId, target, options.command, options.args, options.cwd, timeout)
				},
			)

			const report: RepoSandboxServiceApi["report"] = Effect.fn("RepoSandboxService.report")(
				function* (orgId, target, options) {
					const timeout = Num.ReducerMin.combine(
						SANDBOX_REPORT_MAX_TIMEOUT_SECONDS,
						Num.ReducerMax.combine(1, options.timeoutSeconds),
					)
					const bytes = Num.ReducerMin.combine(
						SANDBOX_REPORT_MAX_OUTPUT_BYTES,
						Num.ReducerMax.combine(1, options.maxOutputBytes),
					)
					return yield* run(orgId, target, options.command, options.args, undefined, timeout, bytes)
				},
			)

			const prepare: RepoSandboxServiceApi["prepare"] = Effect.fn("RepoSandboxService.prepare")(
				function* (orgId, target) {
					yield* run(orgId, target, "true", [], undefined, SANDBOX_DEFAULT_TIMEOUT_SECONDS)
				},
			)

			return { grep, listFiles, readFile, exec, report, prepare } satisfies RepoSandboxServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
