import type { RepoScanRow } from "@maple/db/tables"
import type {
	GitCommitSha,
	RepoScanJob,
	RepoScanTrigger,
	UnknownVcsProviderError,
	VcsInstallation,
	VcsRepo,
	VcsRepositoryRef,
} from "@maple/domain/http"
import { SandboxRunCheckoutPending } from "@maple/domain/sandbox"
import {
	Array as Arr,
	Cause,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Result,
	Schema,
	String as Str,
} from "effect"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { VcsProviderRegistry } from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { RepoScanSink } from "@maple/backend/services/integrations/vcs/PullRequestEventSink"
import { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import type { SandboxError } from "@maple/backend/services/sandbox/contract"
import {
	RepoSandboxService,
	SANDBOX_REPORT_MAX_OUTPUT_BYTES,
	type SandboxCommandResult,
} from "@maple/backend/services/sandbox/RepoSandboxService"
import {
	GITLEAKS_SCRIPT,
	MAX_FINDINGS_PER_KIND,
	parseMisconfigurationReport,
	parseSecretReport,
	TRIVY_SCRIPT,
} from "@maple/domain/repo-scan-reports"
import { RepoScanStore } from "./RepoScanStore"

// Scans a repository's tracked branch head in the repository sandbox: gitleaks over the history
// since the last scanned commit (all of it the first time), then `trivy config` over the tree.

/** How long each scanner may run inside the container; the call allows a little more. */
export const GITLEAKS_TIMEOUT_SECONDS = 300
export const TRIVY_TIMEOUT_SECONDS = 180
const CALL_SLACK_SECONDS = 30
/** A scan `running` longer than this died with its worker; the next scan of the repo settles it. */
export const ABANDONED_AFTER_MS = 30 * 60 * 1000
/** A job whose checkout was still cloning waits this long before trying again, at most this often. */
export const CHECKOUT_RETRY_DELAY_SECONDS = 120
export const MAX_CHECKOUT_WAITS = 3

export class RepoScanError extends Schema.TaggedError<RepoScanError>()("@maple/repo-scan/RepoScanError", {
	message: Schema.String,
	repositoryId: Schema.String,
	cause: Schema.optionalKey(Schema.Defect()),
}) {}

type UnreachableReason = "blocked" | "unavailable" | "installation_gone"

export type RepoScanOutcome =
	| { readonly _tag: "Scanned"; readonly scan: RepoScanRow }
	/** The org is not in the `securityPosture` rollout. */
	| { readonly _tag: "Disabled" }
	/** The head was scanned already, or a scan of it is running. */
	| { readonly _tag: "Unchanged" }
	| { readonly _tag: "EmptyRepository" }
	| { readonly _tag: "RepositoryUnreachable"; readonly reason: UnreachableReason }
	/** The sandbox was still cloning the commit; the failed scan row says so. */
	| { readonly _tag: "CheckoutPending"; readonly scan: RepoScanRow }
	| { readonly _tag: "Failed"; readonly scan: RepoScanRow }

/** The provider read a scan makes; tests stub only this. */
export type RepoScanHeadSource = Pick<VcsProviderClient, "resolveRef">

export class RepoScanHeads extends Context.Service<
	RepoScanHeads,
	{ readonly resolve: (provider: string) => Effect.Effect<RepoScanHeadSource, UnknownVcsProviderError> }
>()("@maple/backend/services/repo-scan/RepoScanHeads") {
	static readonly layer = Layer.effect(
		this,
		Effect.gen(function* () {
			const registry = yield* VcsProviderRegistry
			return { resolve: registry.resolve }
		}),
	).pipe(Layer.provide(VcsProviderRegistry.layer))
}

export interface RepoScannerApi {
	readonly scan: (
		installation: VcsInstallation,
		repository: VcsRepo,
		trigger: RepoScanTrigger,
	) => Effect.Effect<RepoScanOutcome, RepoScanError>
}

const unreachable = (reason: UnreachableReason) => () =>
	Effect.succeed(Result.fail<UnreachableReason>(reason))

const isCheckoutPending = (error: SandboxError): boolean =>
	error._tag === "@maple/backend/sandbox/SandboxSpawnError" &&
	Schema.is(SandboxRunCheckoutPending)(error.cause)

/** What a failed scanner said, bounded; the scripts never print a secret value to stderr. */
const excerpt = (text: string) => Str.slice(0, 500)(Str.trim(text))

class ScannerFailed extends Schema.TaggedError<ScannerFailed>()("@maple/repo-scan/ScannerFailed", {
	message: Schema.String,
	checkoutPending: Schema.Boolean,
}) {}

export class RepoScanner extends Context.Service<RepoScanner, RepoScannerApi>()(
	"@maple/backend/services/repo-scan/RepoScanner",
	{
		make: Effect.gen(function* () {
			const store = yield* RepoScanStore
			const sandbox = yield* RepoSandboxService
			const heads = yield* RepoScanHeads
			const featureFlags = yield* OrganizationFeatureFlagsService

			/** One scanner run; a non-zero exit or an unusable answer fails it with what went wrong. */
			const runScanner = (
				name: string,
				repository: VcsRepo,
				commitSha: GitCommitSha,
				args: ReadonlyArray<string>,
				timeoutSeconds: number,
			): Effect.Effect<SandboxCommandResult, ScannerFailed> =>
				sandbox
					.report(
						repository.orgId,
						{ repository: repository.fullName, ref: commitSha },
						{
							command: "sh",
							args,
							timeoutSeconds: timeoutSeconds + CALL_SLACK_SECONDS,
							maxOutputBytes: SANDBOX_REPORT_MAX_OUTPUT_BYTES,
						},
					)
					.pipe(
						Effect.mapError(
							(error) =>
								new ScannerFailed({
									message: `${name} could not run: ${excerpt(
										error._tag === "@maple/backend/sandbox/SandboxTimeoutError"
											? `it ran past ${Duration.toSeconds(error.maxWallTime)}s`
											: error.message,
									)}`,
									checkoutPending: isCheckoutPending(error),
								}),
						),
						Effect.filterOrFail(
							(result) => result.exitCode === 0,
							(result) =>
								new ScannerFailed({
									message: `${name} exited ${result.exitCode}: ${excerpt(result.stderr) || "no output"}`,
									checkoutPending: false,
								}),
						),
						Effect.withSpan(`RepoScanner.${name}`),
					)

			const scan: RepoScannerApi["scan"] = Effect.fn("RepoScanner.scan")(
				function* (installation, repository, trigger) {
					const orgId = repository.orgId
					const ref = repository.trackedBranch ?? repository.defaultBranch
					yield* Effect.annotateCurrentSpan({
						orgId,
						"vcs.repository.id": repository.id,
						"maple.repo_scan.trigger": trigger,
					})
					const scanError = (message: string) => (cause: unknown) =>
						new RepoScanError({ message, repositoryId: repository.id, cause })
					const flags = yield* featureFlags.flags(orgId)
					if (!flags.securityPosture) {
						yield* Effect.annotateCurrentSpan({ "maple.repo_scan.outcome": "disabled" })
						return { _tag: "Disabled" } satisfies RepoScanOutcome
					}
					const repo: VcsRepositoryRef = {
						externalRepoId: repository.externalRepoId,
						owner: repository.owner,
						name: repository.name,
					}
					const provider = yield* heads
						.resolve(repository.provider)
						.pipe(Effect.mapError(scanError("Could not use the repository's provider")))
					const resolved = yield* provider.resolveRef(installation, repo, ref).pipe(
						Effect.map((head) => Result.succeed(head)),
						Effect.catchTags({
							"@maple/http/errors/VcsRepositoryBlockedError": unreachable("blocked"),
							"@maple/http/errors/VcsRepoUnavailableError": unreachable("unavailable"),
							"@maple/http/errors/VcsInstallationGoneError": unreachable("installation_gone"),
						}),
						Effect.mapError(scanError(`Could not resolve ${ref}`)),
					)
					if (Result.isFailure(resolved)) {
						yield* Effect.annotateCurrentSpan({
							"maple.repo_scan.outcome": "repository_unreachable",
							"maple.repo_scan.skip_reason": resolved.failure,
						})
						return {
							_tag: "RepositoryUnreachable",
							reason: resolved.failure,
						} satisfies RepoScanOutcome
					}
					if (Option.isNone(resolved.success))
						return { _tag: "EmptyRepository" } satisfies RepoScanOutcome
					const commitSha = resolved.success.value
					yield* Effect.annotateCurrentSpan({ "vcs.ref.head.revision": commitSha })

					const now = yield* Clock.currentTimeMillis
					yield* store
						.failAbandonedScans({
							orgId,
							repositoryId: repository.id,
							startedBefore: now - ABANDONED_AFTER_MS,
						})
						.pipe(Effect.mapError(scanError("Could not settle abandoned scans")))
					const newest = yield* store
						.latestScan({ orgId, repositoryId: repository.id, anyStatus: true })
						.pipe(Effect.mapError(scanError("Could not read the last scan")))
					const completed = yield* store
						.latestScan({ orgId, repositoryId: repository.id })
						.pipe(Effect.mapError(scanError("Could not read the last scan")))
					const running = Option.exists(newest, (row) => row.status === "running")
					const headScanned = Option.exists(completed, (row) => row.commitSha === commitSha)
					// A manual request rescans the head (new rules, new Trivy checks); nothing rescans a running one.
					if (running || (headScanned && trigger !== "manual")) {
						yield* Effect.annotateCurrentSpan({ "maple.repo_scan.outcome": "unchanged" })
						return { _tag: "Unchanged" } satisfies RepoScanOutcome
					}
					// History up to the last completed scan was read; only what came after needs reading.
					const base = Option.match(completed, {
						onNone: () => null,
						onSome: (row) => (row.commitSha === commitSha ? null : row.commitSha),
					})
					const started = yield* store
						.startScan({
							orgId,
							repositoryId: repository.id,
							commitSha,
							ref,
							trigger,
							secretBaseSha: base,
						})
						.pipe(Effect.mapError(scanError("Could not start the scan")))

					const run = Effect.gen(function* () {
						const secretOutput = yield* runScanner(
							"gitleaks",
							repository,
							commitSha,
							["-c", GITLEAKS_SCRIPT, "sh", base ?? "", String(GITLEAKS_TIMEOUT_SECONDS)],
							GITLEAKS_TIMEOUT_SECONDS,
						)
						const trivyOutput = yield* runScanner(
							"trivy",
							repository,
							commitSha,
							["-c", TRIVY_SCRIPT, "sh", String(TRIVY_TIMEOUT_SECONDS)],
							TRIVY_TIMEOUT_SECONDS,
						)
						const readFailure =
							(scanner: string, output: SandboxCommandResult) => (error: { message: string }) =>
								new ScannerFailed({
									message: output.truncated
										? `The ${scanner} report was larger than the ${SANDBOX_REPORT_MAX_OUTPUT_BYTES / 1024 / 1024} MiB a scan reads`
										: error.message,
									checkoutPending: false,
								})
						const secrets = yield* parseSecretReport(secretOutput.stdout).pipe(
							Effect.mapError(readFailure("secret", secretOutput)),
						)
						const misconfigurations = yield* parseMisconfigurationReport(trivyOutput.stdout).pipe(
							Effect.mapError(readFailure("misconfiguration", trivyOutput)),
						)
						const cut = (kind: string, total: number) =>
							total > MAX_FINDINGS_PER_KIND
								? [
										`${total - MAX_FINDINGS_PER_KIND} ${kind} past the ${MAX_FINDINGS_PER_KIND} a scan keeps were left out`,
									]
								: []
						const notes = [
							...cut("secrets", secrets.total),
							...cut("misconfigurations", misconfigurations.total),
						]
						yield* Effect.annotateCurrentSpan({
							"maple.repo_scan.secret_mode": secrets.mode,
							"maple.repo_scan.secrets": secrets.total,
							"maple.repo_scan.misconfigurations": misconfigurations.total,
						})
						return yield* store
							.completeScan({
								orgId,
								scanId: started.id,
								secretMode: secrets.mode,
								secrets: secrets.findings,
								misconfigurations: misconfigurations.findings,
								misconfigurationsComplete: misconfigurations.total <= MAX_FINDINGS_PER_KIND,
								...(notes.length === 0 ? undefined : { note: Arr.join(notes, "; ") }),
							})
							.pipe(Effect.mapError(scanError("Could not store the scan")))
					})

					const fail = (message: string) =>
						store
							.failScan({ orgId, scanId: started.id, error: message })
							.pipe(Effect.mapError(scanError("Could not record the failed scan")))

					return yield* run.pipe(
						Effect.matchEffect({
							onSuccess: (row) =>
								Effect.annotateCurrentSpan({ "maple.repo_scan.outcome": "scanned" }).pipe(
									Effect.as({ _tag: "Scanned", scan: row } satisfies RepoScanOutcome),
								),
							onFailure: (error) =>
								error._tag === "@maple/repo-scan/ScannerFailed"
									? Effect.gen(function* () {
											const row = yield* fail(
												error.checkoutPending
													? "The sandbox was still cloning the repository; the scan is retried shortly"
													: error.message,
											)
											yield* Effect.annotateCurrentSpan({
												"maple.repo_scan.outcome": error.checkoutPending
													? "checkout_pending"
													: "failed",
											})
											return error.checkoutPending
												? ({
														_tag: "CheckoutPending",
														scan: row,
													} satisfies RepoScanOutcome)
												: ({ _tag: "Failed", scan: row } satisfies RepoScanOutcome)
										})
									: fail(error.message).pipe(Effect.andThen(Effect.fail(error))),
						}),
						// An interruption or a defect still settles the row.
						Effect.onInterrupt(() =>
							fail("The scan was interrupted before it finished").pipe(Effect.ignore),
						),
						Effect.tapDefect((defect) =>
							fail(summarizeCause(Cause.die(defect))).pipe(Effect.ignore),
						),
					)
				},
			)

			return { scan } satisfies RepoScannerApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(RepoScanStore.layer, RepoScanHeads.layer)),
	)
}

/**
 * Binds the VCS sync's repo-scan jobs to the scanner. A failed scan is recorded on its row and
 * logged; a checkout still cloning is retried after a delay, a few times.
 */
export const RepoScanSinkLive = Layer.effect(
	RepoScanSink,
	Effect.gen(function* () {
		const scanner = yield* RepoScanner
		const queue = yield* VcsSyncQueue
		const onScanRequested = (installation: VcsInstallation, repository: VcsRepo, job: RepoScanJob) =>
			scanner.scan(installation, repository, job.trigger).pipe(
				Effect.flatMap((outcome) => {
					const waits = job.checkoutWaits ?? 0
					if (outcome._tag !== "CheckoutPending" || waits >= MAX_CHECKOUT_WAITS) return Effect.void
					return queue
						.send(
							{ ...job, checkoutWaits: waits + 1 },
							{ delaySeconds: CHECKOUT_RETRY_DELAY_SECONDS },
						)
						.pipe(
							Effect.catch((error) =>
								Effect.logWarning("[RepoScan] could not requeue the scan").pipe(
									Effect.annotateLogs({ error: error.message }),
								),
							),
						)
				}),
				Effect.catch((error) =>
					Effect.logWarning("[RepoScan] scan failed").pipe(
						Effect.annotateLogs({
							orgId: repository.orgId,
							repository: repository.fullName,
							trigger: job.trigger,
							error: error.message,
						}),
					),
				),
			)
		return { onScanRequested }
	}),
)
