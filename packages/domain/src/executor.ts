/**
 * The wire between maple-ai and the sandbox Worker's execution sandbox (`Executor`).
 *
 * One executor per security audit run: prepare installs the commit and its dependencies once,
 * then each agent command runs inside the executor's isolation (no network, its own uid, a bounded
 * scratch, resource limits). Everything crosses a service binding as JSON, so it is data only.
 */
import { Number as Num, Schema, Array as Arr, String as Str } from "effect"
import { SandboxCheckout } from "./sandbox"

export const EXECUTOR_PREPARE_PATH = "/internal/executor/prepare"
export const EXECUTOR_RUN_PATH = "/internal/executor/run"
export const EXECUTOR_RELEASE_PATH = "/internal/executor/release"
export const EXECUTOR_DESTROY_PATH = "/internal/executor/destroy"

/**
 * How long an idle executor lives. Recon and synthesis send it no commands after prepare, so this
 * outlasts parallel recon and two syntheses at the audit agent rail. The run destroys it when it ends.
 */
export const EXECUTOR_INACTIVITY_TIMEOUT_MS = Num.multiply(Num.multiply(Num.multiply(4, 60), 60), 1000)

/** What every target-controlled command is held to; the agents' prompt quotes {@link executorLimitsText}. */
export const EXECUTOR_LIMITS = {
	memoryBytes: Num.multiply(Num.multiply(1024, 1024), 1024),
	processes: 256,
	fileSizeBytes: Num.multiply(Num.multiply(64, 1024), 1024),
	openFiles: 1024,
	scratchBytes: Num.multiply(Num.multiply(512, 1024), 1024),
	defaultTimeoutMs: 60_000,
	maxTimeoutMs: 300_000,
	/** Per output stream; the rest is counted, not returned. */
	outputBytes: Num.multiply(32, 1024),
	promotedFileBytes: Num.multiply(256, 1024),
	promotedTotalBytes: Num.multiply(1024, 1024),
	promotedFiles: 16,
} as const

const mib = (bytes: number) => `${Num.round(Num.divideUnsafe(bytes, Num.multiply(1024, 1024)), 0)} MiB`

export const executorLimitsText = (): string =>
	Arr.join(
		[
			"no network (loopback only)",
			`${mib(EXECUTOR_LIMITS.memoryBytes)} memory`,
			`${EXECUTOR_LIMITS.processes} processes`,
			`${mib(EXECUTOR_LIMITS.fileSizeBytes)} per written file`,
			`${mib(EXECUTOR_LIMITS.scratchBytes)} scratch`,
			`${Num.divideUnsafe(EXECUTOR_LIMITS.maxTimeoutMs, 1000)}s wall clock per command`,
			"the checkout and its installed dependencies are read-only; only your scratch is writable",
			`up to ${EXECUTOR_LIMITS.promotedFiles} promoted scratch files per command, ${Num.divideUnsafe(EXECUTOR_LIMITS.promotedFileBytes, 1024)} KiB each, ${Num.divideUnsafe(EXECUTOR_LIMITS.promotedTotalBytes, 1024)} KiB in total`,
		],
		"; ",
	)

const Bounded = (max: number) => Schema.String.check(Schema.isMaxLength(max))
const Message = Bounded(Num.multiply(4, 1024))

/** One executor per run; the key is the run id. */
export const ExecutorKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u))

const WINDOWS_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/u

/** The skill's canonical agent id: lowercase so ids cannot collide by case, never a device name. */
export const ExecutorAgentId = Schema.String.check(
	Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/u),
	Schema.makeFilter((value: string) => !WINDOWS_DEVICE_NAMES.test(value), {
		title: "executorAgentId",
		expected: "an agent id that is not a Windows device name",
	}),
)

/**
 * A scratch-relative file to promote. Rejects what step 1 of the skill's promotion procedure
 * rejects (absolute, empty, `.` or `..` components); symlinked components are refused in the
 * container, where the walk is made without following links.
 */
export const ExecutorScratchPath = Schema.String.check(
	Schema.isMaxLength(512),
	Schema.makeFilter(
		(value: string) =>
			!Str.startsWith("/")(value) &&
			!/\p{Cc}/u.test(value) &&
			Arr.every(Str.split("/")(value), (part) => part !== "" && part !== "." && part !== ".."),
		{ title: "executorScratchPath", expected: "a scratch-relative path with no empty, `.` or `..` part" },
	),
)

export class ExecutorPromotion extends Schema.Class<ExecutorPromotion>("ExecutorPromotion")({
	path: ExecutorScratchPath,
	maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: EXECUTOR_LIMITS.promotedFileBytes })),
}) {}

export class ExecutorPrepareRequest extends Schema.Class<ExecutorPrepareRequest>("ExecutorPrepareRequest")({
	executorKey: ExecutorKey,
	/** The token reaches only the registry gateway, never the container. */
	checkout: SandboxCheckout,
}) {}

export const ExecutorWorkingDirectory = Schema.Literals(["checkout", "scratch"])
export type ExecutorWorkingDirectory = typeof ExecutorWorkingDirectory.Type

export class ExecutorRunRequest extends Schema.Class<ExecutorRunRequest>("ExecutorRunRequest")({
	executorKey: ExecutorKey,
	agentId: ExecutorAgentId,
	/** A bash program, run as the agent's own unprivileged uid. */
	command: Bounded(Num.multiply(16, 1024)).check(
		Schema.makeFilter((value: string) => !Str.includes("\u0000")(value), {
			title: "executorCommand",
			expected: "a command with no NUL byte",
		}),
	),
	cwd: ExecutorWorkingDirectory,
	timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: EXECUTOR_LIMITS.maxTimeoutMs })),
	promote: Schema.Array(ExecutorPromotion).check(Schema.isMaxLength(EXECUTOR_LIMITS.promotedFiles)),
}) {}

/** One agent command, as the audit asks for it; the run and agent are added on the way. */
export interface ExecutorCommandInput {
	readonly command: string
	readonly cwd: ExecutorWorkingDirectory
	readonly timeoutMs: number
	readonly promote: ReadonlyArray<ExecutorPromotion>
}

/**
 * The agent is done with the executor: its processes, scratch, cgroup and promoted artifacts are
 * removed, and later commands under its id are refused.
 */
export class ExecutorReleaseRequest extends Schema.Class<ExecutorReleaseRequest>("ExecutorReleaseRequest")({
	executorKey: ExecutorKey,
	agentId: ExecutorAgentId,
}) {}

export class ExecutorDestroyRequest extends Schema.Class<ExecutorDestroyRequest>("ExecutorDestroyRequest")({
	executorKey: ExecutorKey,
}) {}

/** The executor could not be reached or could not run the request. */
export class ExecutorUnavailable extends Schema.TaggedClass<ExecutorUnavailable>()("ExecutorUnavailable", {
	message: Message,
}) {}

/** One lockfile's install during prepare. */
export class ExecutorInstall extends Schema.Class<ExecutorInstall>("ExecutorInstall")({
	/** Checkout-relative directory holding the lockfile; `.` is the root. */
	dir: Schema.String,
	manager: Schema.Literals(["npm", "pnpm", "bun", "yarn"]),
	outcome: Schema.Literals(["installed", "failed", "skipped"]),
	detail: Message,
}) {}

export class ExecutorPrepared extends Schema.TaggedClass<ExecutorPrepared>()("ExecutorPrepared", {
	installs: Schema.Array(ExecutorInstall),
}) {}

/** Prepare is running in the background; ask again shortly. Not a failure. */
export class ExecutorPreparing extends Schema.TaggedClass<ExecutorPreparing>()("ExecutorPreparing", {
	message: Message,
}) {}

export class ExecutorPrepareFailed extends Schema.TaggedClass<ExecutorPrepareFailed>()(
	"ExecutorPrepareFailed",
	{ message: Message },
) {}

export const ExecutorPrepareResponse = Schema.Union([
	ExecutorPrepared,
	ExecutorPreparing,
	ExecutorPrepareFailed,
	ExecutorUnavailable,
])
export type ExecutorPrepareResponse = typeof ExecutorPrepareResponse.Type

export class ExecutorArtifact extends Schema.Class<ExecutorArtifact>("ExecutorArtifact")({
	path: Schema.String,
	bytes: Schema.Finite,
	sha256: Schema.String,
	/** The first few KiB as UTF-8, so the agent can cite what it promoted. */
	preview: Bounded(Num.multiply(8, 1024)),
}) {}

export class ExecutorRejectedArtifact extends Schema.Class<ExecutorRejectedArtifact>(
	"ExecutorRejectedArtifact",
)({
	path: Schema.String,
	reason: Message,
}) {}

export class ExecutorRunExited extends Schema.TaggedClass<ExecutorRunExited>()("ExecutorRunExited", {
	exitCode: Schema.Finite,
	timedOut: Schema.Boolean,
	stdout: Schema.String,
	stderr: Schema.String,
	/** Each stream's full size in bytes, before the cut at {@link EXECUTOR_LIMITS}`.outputBytes`. */
	stdoutBytes: Schema.Finite,
	stderrBytes: Schema.Finite,
	/** The stream was cut; what came back is its prefix. */
	stdoutTruncated: Schema.Boolean,
	stderrTruncated: Schema.Boolean,
	wallTimeMs: Schema.Finite,
	promoted: Schema.Array(ExecutorArtifact),
	rejected: Schema.Array(ExecutorRejectedArtifact),
}) {}

/** The executor holds no prepared checkout (never prepared, or its container stopped); prepare again. */
export class ExecutorNotPrepared extends Schema.TaggedClass<ExecutorNotPrepared>()("ExecutorNotPrepared", {
	message: Message,
}) {}

export const ExecutorRunResponse = Schema.Union([ExecutorRunExited, ExecutorNotPrepared, ExecutorUnavailable])
export type ExecutorRunResponse = typeof ExecutorRunResponse.Type

export class ExecutorReleased extends Schema.TaggedClass<ExecutorReleased>()("ExecutorReleased", {}) {}

export const ExecutorReleaseResponse = Schema.Union([ExecutorReleased, ExecutorUnavailable])
export type ExecutorReleaseResponse = typeof ExecutorReleaseResponse.Type

export class ExecutorDestroyed extends Schema.TaggedClass<ExecutorDestroyed>()("ExecutorDestroyed", {}) {}

export const ExecutorDestroyResponse = Schema.Union([ExecutorDestroyed, ExecutorUnavailable])
export type ExecutorDestroyResponse = typeof ExecutorDestroyResponse.Type
