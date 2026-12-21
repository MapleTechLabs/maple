/**
 * @yielded/agent's `Sandbox` port over Cloudflare's Sandbox container.
 *
 * The contract asks an implementation to enforce each requested feature or
 * reject it, so this one is explicit about its posture. It provides: an isolated
 * container, exactly one repository mount, a wall clock, an output bound, and
 * `NetworkDisabled` — enforced by running the command in a fresh network
 * namespace, and refused outright when the container cannot open one, so a
 * command that asked for no egress never runs with it. It does not provide: an
 * allowlist (it can only switch egress on or off), CPU or memory limits,
 * secrets, or artifacts.
 *
 * What the container does have, unlike the archive-based predecessor, is real
 * git history: the checkout is a full clone at the requested commit.
 */
import { OrgId } from "@maple/domain/http"
import {
	SANDBOX_COMMAND_ENV_NAMES,
	SandboxCheckout,
	SandboxExecRequest,
	type SandboxExecResponse,
	SandboxRunUnavailable,
} from "@maple/domain/sandbox"
import {
	Sandbox,
	SandboxArtifact,
	SANDBOX_DIAGNOSTIC_MAX_LENGTH,
	SandboxExited,
	SandboxOutput,
	SandboxResourceUse,
	SandboxSpawnError,
	SandboxStarted,
	SandboxTimeoutError,
	SandboxUnsupportedRequestError,
	type SandboxError,
	type SandboxEvent,
	type SandboxRequest,
} from "@maple/backend-security/sandbox/contract"
import {
	Number as Num,
	Duration,
	Effect,
	Layer,
	Option,
	Schedule,
	Schema,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import { SandboxClient } from "@maple/backend-security/sandbox/client"
import { VcsSourceService, type RepositoryCheckout } from "@maple/backend-vcs/VcsSourceService"
import {
	parseRepoMountSource,
	REPO_MOUNT_TARGET,
	REPO_SANDBOX_IMPLEMENTATION,
	REPO_SANDBOX_RUNTIME,
} from "./repo-mount"

export const IMPLEMENTATION = REPO_SANDBOX_IMPLEMENTATION

const unsupported = (feature: SandboxUnsupportedRequestError["feature"], message: string) =>
	new SandboxUnsupportedRequestError({ implementation: IMPLEMENTATION, feature, message })

/**
 * The contract's own ceiling on a `SandboxOutput`'s `bytes`, mirrored because it
 * is module-private there. Whether a stream was cut is `truncated`, never `bytes`
 * against the text: invalid UTF-8 decodes to replacement characters.
 */
const CONTRACT_MAX_OUTPUT_BYTES = Num.multiply(Num.multiply(16, 1024), 1024)

const decodeOrgId = Schema.decodeUnknownOption(OrgId)

/**
 * The sandbox Worker answers "still cloning" at once because a cold clone outlives its request
 * cap; this side has no cap, so it waits here instead of handing the model a "call again" it
 * would act on immediately. The clone keeps running after the wait ends, so a later call finds it.
 */
export const CHECKOUT_WAIT = Duration.seconds(90)
const CHECKOUT_POLL = Duration.seconds(2)
const checkoutWait = Schedule.spaced(CHECKOUT_POLL).pipe(Schedule.upTo({ duration: CHECKOUT_WAIT }))

/**
 * Headroom over a command's own wall clock for one call into the sandbox Worker. A container in
 * trouble held calls for over four minutes before answering 500, which spent most of a review's
 * pass on two tool calls; past this the call is reported as the sandbox being unavailable.
 */
export const CALL_HEADROOM = Duration.seconds(60)

const isPending = (answer: Option.Option<SandboxExecResponse>): boolean =>
	Option.isSome(answer) && answer.value._tag === "SandboxRunCheckoutPending"

interface AdmittedRequest {
	readonly orgId: OrgId
	readonly repository: string
	readonly ref: string | undefined
	/** Checkout-relative working directory. */
	readonly cwd: string
}

/** Everything the contract lets a request ask for that this implementation cannot honour, refused up front. */
export const admit = (
	request: SandboxRequest,
): Effect.Effect<AdmittedRequest, SandboxUnsupportedRequestError> =>
	Effect.gen(function* () {
		if (
			request.runtime.kind !== REPO_SANDBOX_RUNTIME.kind ||
			request.runtime.identity !== REPO_SANDBOX_RUNTIME.identity
		)
			return yield* unsupported(
				"runtime",
				`only the ${REPO_SANDBOX_RUNTIME.identity} container runtime is available`,
			)
		if (request.network._tag !== "NetworkDisabled")
			return yield* unsupported(
				"network",
				"this sandbox can only switch egress off entirely; it cannot enforce a destination allowlist",
			)
		// The container pins one fixed environment, so the allowlist is honoured only
		// when it names exactly that set. A narrower request would still see all of them,
		// and a request this cannot enforce is one the contract says to refuse.
		const supportedEnv = SANDBOX_COMMAND_ENV_NAMES
		const requestedEnv = new Set(request.environment.allow)
		if (
			requestedEnv.size !== supportedEnv.length ||
			Arr.some(supportedEnv, (name) => !requestedEnv.has(name))
		)
			return yield* unsupported(
				"runtime",
				`a command sees exactly ${Arr.join(supportedEnv, ", ")}; this sandbox cannot narrow or widen that set`,
			)
		if (request.limits.cpuCores !== undefined)
			return yield* unsupported("cpu-limit", "per-command CPU limits are not enforced")
		if (request.limits.memoryBytes !== undefined)
			return yield* unsupported("memory-limit", "per-command memory limits are not enforced")
		if (request.secretHandles.length > 0)
			return yield* unsupported("secret-handles", "the repository sandbox takes no secrets")
		if (request.artifactRules.length > 0)
			return yield* unsupported("artifacts", "the repository sandbox releases no artifacts")
		const mount = request.mounts[0]
		if (request.mounts.length !== 1 || mount === undefined)
			return yield* unsupported("mounts", "exactly one repository mount is required")
		if (mount.access !== "read-only")
			return yield* unsupported("mounts", "repository mounts are read-only")
		if (mount.target !== REPO_MOUNT_TARGET)
			return yield* unsupported("mounts", `repository mounts land at ${REPO_MOUNT_TARGET}`)
		const parsed = parseRepoMountSource(mount.source)
		if (Option.isNone(parsed))
			return yield* unsupported(
				"mounts",
				"mount source must be maple-vcs://<orgId>/<owner>/<name>[@ref]",
			)
		const orgId = decodeOrgId(parsed.value.orgId)
		if (Option.isNone(orgId)) return yield* unsupported("mounts", "mount source names no organization")
		if (request.cwd !== REPO_MOUNT_TARGET && !Str.startsWith(`${REPO_MOUNT_TARGET}/`)(request.cwd))
			return yield* unsupported("mounts", `cwd must be inside ${REPO_MOUNT_TARGET}`)
		const cwd =
			request.cwd === REPO_MOUNT_TARGET
				? "."
				: Str.slice(Num.increment(REPO_MOUNT_TARGET.length))(request.cwd)
		if (Str.split("/")(cwd).includes(".."))
			return yield* unsupported("mounts", "cwd must stay inside the mount")
		return { orgId: orgId.value, repository: parsed.value.repository, ref: parsed.value.ref, cwd }
	})

const spawnError = (command: string, message: string, cause?: unknown) =>
	new SandboxSpawnError({
		implementation: IMPLEMENTATION,
		command,
		message: Str.slice(0, SANDBOX_DIAGNOSTIC_MAX_LENGTH)(message),
		...Option.match(Option.fromUndefinedOr(cause), {
			onNone: () => undefined,
			onSome: (cause) => ({ cause }),
		}),
	})

export const toEvents = (
	request: SandboxRequest,
	response: SandboxExecResponse,
): Effect.Effect<ReadonlyArray<SandboxEvent>, SandboxError> => {
	switch (response._tag) {
		case "SandboxRunExited": {
			const events: SandboxEvent[] = [
				new SandboxStarted({
					eventVersion: 1,
					implementation: IMPLEMENTATION,
					runtime: request.runtime,
				}),
			]
			// `bytes` is the stream's true size; whether the container cut it at the
			// requested bound is the Worker's own answer, carried as `truncated`.
			if (response.stdout.length > 0)
				events.push(
					new SandboxOutput({
						eventVersion: 1,
						implementation: IMPLEMENTATION,
						stream: "stdout",
						text: response.stdout,
						bytes: Num.ReducerMin.combine(response.stdoutBytes, CONTRACT_MAX_OUTPUT_BYTES),
						truncated: response.stdoutTruncated,
					}),
				)
			if (response.stderr.length > 0)
				events.push(
					new SandboxOutput({
						eventVersion: 1,
						implementation: IMPLEMENTATION,
						stream: "stderr",
						text: response.stderr,
						bytes: Num.ReducerMin.combine(response.stderrBytes, CONTRACT_MAX_OUTPUT_BYTES),
						truncated: response.stderrTruncated,
					}),
				)
			events.push(
				new SandboxExited({
					eventVersion: 1,
					implementation: IMPLEMENTATION,
					exitCode: response.exitCode,
					resourceUse: new SandboxResourceUse({
						wallTime: Duration.millis(response.wallTimeMs),
						stdoutBytes: Num.ReducerMin.combine(response.stdoutBytes, CONTRACT_MAX_OUTPUT_BYTES),
						stderrBytes: Num.ReducerMin.combine(response.stderrBytes, CONTRACT_MAX_OUTPUT_BYTES),
					}),
					artifacts: [] as ReadonlyArray<SandboxArtifact>,
				}),
			)
			return Effect.succeed(events)
		}
		case "SandboxRunTimedOut":
			return Effect.fail(
				new SandboxTimeoutError({
					implementation: IMPLEMENTATION,
					maxWallTime: request.limits.maxWallTime,
				}),
			)
		case "SandboxRunIsolationUnavailable":
			// Declared unsupported rather than a spawn failure: the container works,
			// it simply cannot provide the network posture that was asked for.
			return Effect.fail(unsupported("network", response.message))
		case "SandboxRunCheckoutPending":
		case "SandboxRunCheckoutFailed":
		case "SandboxRunUnavailable":
			// All three mean the command never started. The contract reserves
			// `SandboxExitError` for a process that ran, and says an exit is never
			// fabricated, so none of these may borrow it. The answer rides as the cause
			// so a caller can tell a clone still running from one that failed.
			return Effect.fail(spawnError(request.command, response.message, response))
	}
}

/**
 * One Cloudflare sandbox per repository per organization.
 *
 * Hashed rather than concatenated: the SDK refuses an id over 63 characters, and
 * an organization id plus `owner/name` passes that for ordinary repositories. A
 * digest is also unambiguous, where a separator could in principle be part of one
 * of the parts it separates.
 */
export const sandboxKey = (orgId: OrgId, checkout: RepositoryCheckout): Effect.Effect<string> =>
	Effect.map(
		Effect.promise(() =>
			crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(
					`${orgId}\u0000${checkout.provider}\u0000${Str.toLowerCase(checkout.fullName)}`,
				),
			),
		),
		(digest) =>
			`repo-${Arr.join(
				Arr.map(Array.from(new Uint8Array(digest).slice(0, 16)), (byte) =>
					Str.padStart(2, "0")(byte.toString(16)),
				),
				"",
			)}`,
	)

export interface CloudflareRepoSandboxDeps {
	readonly resolveCheckout: VcsSourceService["Service"]["resolveCheckout"]
	readonly exec: SandboxClient["Service"]["exec"]
}

export const makeCloudflareRepoSandbox = (deps: CloudflareRepoSandboxDeps): Sandbox["Service"] => ({
	execute: (request) =>
		Stream.unwrap(
			Effect.gen(function* () {
				const admitted = yield* admit(request)
				const checkout = yield* deps
					.resolveCheckout(admitted.orgId, admitted.repository, admitted.ref)
					.pipe(
						Effect.mapError((error) =>
							spawnError(request.command, `${error._tag}: ${error.message}`, error),
						),
					)
				yield* Effect.annotateCurrentSpan({
					"vcs.repository.full_name": checkout.fullName,
					"vcs.ref.head.revision": checkout.sha,
					"maple.sandbox.command": request.command,
				})
				const exec = new SandboxExecRequest({
					sandboxKey: yield* sandboxKey(admitted.orgId, checkout),
					checkout: new SandboxCheckout({
						repository: checkout.fullName,
						sha: checkout.sha,
						remoteUrl: checkout.remoteUrl,
						token: checkout.token,
					}),
					command: request.command,
					args: request.args,
					cwd: admitted.cwd,
					timeoutMs: Duration.toMillis(request.limits.maxWallTime),
					maxOutputBytes: request.limits.maxOutputBytes,
				})
				const callBudget = Duration.sum(request.limits.maxWallTime, CALL_HEADROOM)
				// Each poll is one cheap round trip that only starts a clone on the first call;
				// suspended so every repetition asks the port again rather than replaying one answer.
				// `attempt` counts the schedule steps before this poll, so the last write is the total.
				const poll = Effect.gen(function* () {
					const { attempt } = yield* Schedule.CurrentMetadata
					yield* Effect.annotateCurrentSpan("maple.sandbox.checkout_polls", Num.increment(attempt))
					return yield* deps.exec(exec).pipe(
						Effect.timeoutOrElse({
							duration: callBudget,
							orElse: () =>
								Effect.succeedSome(
									new SandboxRunUnavailable({
										message: `The repository sandbox did not answer within ${Duration.toSeconds(callBudget)}s.`,
									}),
								),
						}),
					)
				})
				const answered = yield* poll.pipe(
					Effect.repeat({ while: isPending, schedule: checkoutWait }),
					Effect.mapError((error) => spawnError(request.command, error.message, error)),
				)
				if (Option.isNone(answered))
					return yield* unsupported("runtime", "no repository sandbox is bound in this deployment")
				if (answered.value._tag === "SandboxRunCheckoutPending")
					return yield* spawnError(
						request.command,
						`The checkout of ${checkout.fullName} at ${checkout.sha} is still being cloned after ${Duration.toSeconds(CHECKOUT_WAIT)}s. The clone continues in the background: gather other evidence first and come back to this repository later rather than calling again immediately.`,
						answered.value,
					)
				const events = yield* toEvents(request, answered.value)
				return Stream.fromIterable(events)
			}),
		),
})

export const CloudflareRepoSandboxLive: Layer.Layer<Sandbox, never, VcsSourceService | SandboxClient> =
	Layer.effect(
		Sandbox,
		Effect.gen(function* () {
			const source = yield* VcsSourceService
			const client = yield* SandboxClient
			return makeCloudflareRepoSandbox({ resolveCheckout: source.resolveCheckout, exec: client.exec })
		}),
	)
