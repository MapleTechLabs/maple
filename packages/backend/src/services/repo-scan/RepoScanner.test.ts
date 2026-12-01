import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	DISABLED_ORGANIZATION_FEATURE_FLAGS,
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
} from "@maple/domain/organization-feature-flags"
import { GitCommitSha, VcsInstallation, VcsRepo, type RepoScanJob, type VcsSyncJob } from "@maple/domain/http"
import { SandboxRunCheckoutPending } from "@maple/domain/sandbox"
import { Duration, Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { RepoScanSink } from "@maple/backend/services/integrations/vcs/PullRequestEventSink"
import { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { SandboxSpawnError, SandboxTimeoutError } from "@maple/backend/services/sandbox/contract"
import { REPO_SANDBOX_IMPLEMENTATION } from "@maple/backend/services/sandbox/repo-mount"
import {
	RepoSandboxService,
	type RepoSandboxServiceApi,
	type ReportOptions,
	type SandboxCommandResult,
} from "@maple/backend/services/sandbox/RepoSandboxService"
import { GITLEAKS_SCRIPT, TRIVY_SCRIPT } from "@maple/domain/repo-scan-reports"
import { MAX_CHECKOUT_WAITS, RepoScanHeads, RepoScanner, RepoScanSinkLive } from "./RepoScanner"
import { RepoScanStore } from "./RepoScanStore"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const sha = (digit: string) => Schema.decodeSync(GitCommitSha)(Str.repeat(40)(digit))

const installation = Schema.decodeSync(VcsInstallation)({
	id: "5b2a6c1e-0d3f-4a8b-9c7e-1f2a3b4c5d6e",
	orgId: "org_scan",
	provider: "github",
	externalInstallationId: "42",
	accountLogin: "octo",
	accountType: "organization",
	accountAvatarUrl: null,
	externalAccountId: "100",
	repositorySelection: "all",
	status: "active",
	suspendedAt: null,
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: {},
	repositoryDiscovery: null,
	installedByUserId: "user_1",
	createdAt: 0,
	updatedAt: 0,
})

const repository = Schema.decodeSync(VcsRepo)({
	id: "7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70",
	orgId: "org_scan",
	installationId: installation.id,
	provider: "github",
	externalRepoId: "7",
	owner: "octo",
	name: "repo",
	fullName: "octo/repo",
	defaultBranch: "main",
	trackedBranch: "main",
	htmlUrl: "https://github.com/octo/repo",
	isPrivate: true,
	isArchived: false,
	status: "active",
	syncStatus: "ready",
	lastSyncedAt: null,
	lastSyncError: null,
	prReviewEnabled: false,
	createdAt: 0,
	updatedAt: 0,
})

const ok = (stdout: string): SandboxCommandResult => ({
	exitCode: 0,
	stdout,
	stderr: "",
	wallTimeMs: 5,
	truncated: false,
})

// Shaped like the real reports (`packages/domain/fixtures/repo-scan-*.json`), cut to what the scanner reads.
const secretRow = (rule: string, line: number) => ({
	RuleID: rule,
	Description: "Identified a pattern that may indicate AWS credentials",
	StartLine: line,
	EndLine: line,
	File: "config.ini",
	Commit: "1a8482839377fe69328e9d260bb288eb33c63267",
	Date: "2026-12-01T18:10:32Z",
	Fingerprint: `1a8482839377fe69328e9d260bb288eb33c63267:config.ini:${rule}:${line}`,
})
const secretOutput = (mode: "full" | "incremental") =>
	ok(`${mode}\n${JSON.stringify([secretRow("aws-access-token", 1), secretRow("generic-api-key", 2)])}`)
const misconfiguration = (id: string, resource: string) => ({
	ID: id,
	Title: id,
	Severity: "HIGH",
	Status: "FAIL",
	CauseMetadata: { Resource: resource, StartLine: 7, EndLine: 7 },
})
const trivyOutput = ok(
	JSON.stringify({
		Results: [
			{
				Target: "infra/main.tf",
				Type: "terraform",
				Misconfigurations: [
					misconfiguration("AWS-0086", "aws_s3_bucket_public_access_block.assets"),
					misconfiguration("AWS-0087", "aws_s3_bucket_public_access_block.assets"),
				],
			},
		],
	}),
)

interface Harness {
	/** The ref each report call asked for and the arguments after the script. */
	readonly calls: Array<{
		readonly script: string
		readonly ref: string | undefined
		readonly args: ReadonlyArray<string>
	}>
	readonly sent: Array<{ readonly job: VcsSyncJob; readonly delaySeconds: number | undefined }>
	head: string
	gitleaks: (
		options: ReportOptions,
	) => Effect.Effect<SandboxCommandResult, SandboxSpawnError | SandboxTimeoutError>
	trivy: () => Effect.Effect<SandboxCommandResult>
}

const harness = (): Harness => ({
	calls: [],
	sent: [],
	head: sha("a"),
	gitleaks: (options) => Effect.succeed(secretOutput(options.args[3] === "" ? "full" : "incremental")),
	trivy: () => Effect.succeed(trivyOutput),
})

const layerFor = (h: Harness, enabled = true) => {
	const unused = () => Effect.die("not used by the scanner")
	const sandbox: RepoSandboxServiceApi = {
		grep: unused,
		listFiles: unused,
		readFile: unused,
		exec: unused,
		prepare: unused,
		report: (_org, target, options) =>
			Effect.suspend(() => {
				const script = options.args[1] ?? ""
				h.calls.push({ script, ref: target.ref, args: options.args.slice(3) })
				return script === GITLEAKS_SCRIPT ? h.gitleaks(options) : h.trivy()
			}),
	}
	const db = createTestDb(trackedDbs)
	const store = RepoScanStore.layer.pipe(Layer.provide(db.layer))
	const deps = Layer.mergeAll(
		store,
		Layer.succeed(RepoSandboxService, sandbox),
		Layer.succeed(RepoScanHeads, {
			resolve: () =>
				Effect.succeed({
					resolveRef: () => Effect.succeedSome(Schema.decodeSync(GitCommitSha)(h.head)),
				}),
		}),
		OrganizationFeatureFlagsService.fixed(
			enabled ? ENABLED_ORGANIZATION_FEATURE_FLAGS : DISABLED_ORGANIZATION_FEATURE_FLAGS,
		),
		Layer.succeed(VcsSyncQueue, {
			send: (job, options) =>
				Effect.sync(() => void h.sent.push({ job, delaySeconds: options?.delaySeconds })),
			sendBatch: () => Effect.void,
		}),
	)
	const scanner = Layer.effect(RepoScanner, RepoScanner.make).pipe(Layer.provide(deps))
	return Layer.mergeAll(scanner, RepoScanSinkLive.pipe(Layer.provide(scanner), Layer.provide(deps)), deps)
}

const findingsOf = (kind: "secret" | "misconfiguration") =>
	Effect.flatMap(RepoScanStore, (store) =>
		store.listFindings({ orgId: repository.orgId, kind, repositoryId: repository.id, limit: 100 }),
	)

describe("RepoScanner", () => {
	it.effect("reads the whole history first, then only the commits since the last scanned head", () => {
		const h = harness()
		return Effect.gen(function* () {
			const scanner = yield* RepoScanner
			const first = yield* scanner.scan(installation, repository, "push")
			assert.strictEqual(first._tag, "Scanned")
			if (first._tag !== "Scanned") return
			assert.strictEqual(first.scan.secretMode, "full")
			assert.strictEqual(first.scan.secretBaseSha, null)
			assert.strictEqual(first.scan.secretCount, 2)
			assert.strictEqual(first.scan.misconfigurationCount, 2)
			assert.deepStrictEqual(
				Arr.map(h.calls, (call) => [
					call.script === GITLEAKS_SCRIPT ? "gitleaks" : "trivy",
					call.ref,
					call.args[0],
				]),
				[
					["gitleaks", sha("a"), ""],
					["trivy", sha("a"), "180"],
				],
			)
			assert.strictEqual(h.calls[1]?.script, TRIVY_SCRIPT)

			h.head = sha("b")
			yield* TestClock.adjust("1 minute")
			const second = yield* scanner.scan(installation, repository, "push")
			assert.strictEqual(second._tag, "Scanned")
			if (second._tag !== "Scanned") return
			assert.strictEqual(second.scan.secretMode, "incremental")
			assert.strictEqual(second.scan.secretBaseSha, sha("a"))
			assert.strictEqual(h.calls[2]?.args[0], sha("a"))
			assert.strictEqual((yield* findingsOf("secret")).length, 2)
			assert.strictEqual((yield* findingsOf("misconfiguration")).length, 2)
		}).pipe(Effect.provide(layerFor(h)))
	})

	it.effect("skips a head already scanned unless someone asked for it", () => {
		const h = harness()
		return Effect.gen(function* () {
			const scanner = yield* RepoScanner
			yield* scanner.scan(installation, repository, "push")
			yield* TestClock.adjust("1 minute")
			const again = yield* scanner.scan(installation, repository, "schedule")
			assert.strictEqual(again._tag, "Unchanged")
			const manual = yield* scanner.scan(installation, repository, "manual")
			assert.strictEqual(manual._tag, "Scanned")
			// The manual rescan of the same head reads the history again rather than an empty range.
			assert.strictEqual(h.calls[2]?.args[0], "")
		}).pipe(Effect.provide(layerFor(h)))
	})

	it.effect("does nothing for an org outside the rollout", () => {
		const h = harness()
		return Effect.gen(function* () {
			const scanner = yield* RepoScanner
			const outcome = yield* scanner.scan(installation, repository, "push")
			assert.strictEqual(outcome._tag, "Disabled")
			assert.deepStrictEqual(h.calls, [])
		}).pipe(Effect.provide(layerFor(h, false)))
	})

	it.effect("records a scanner that failed, with what it said", () => {
		const h = harness()
		h.gitleaks = () => Effect.succeed({ ...ok(""), exitCode: 2, stderr: "fatal: bad object" })
		return Effect.gen(function* () {
			const scanner = yield* RepoScanner
			const outcome = yield* scanner.scan(installation, repository, "push")
			assert.strictEqual(outcome._tag, "Failed")
			if (outcome._tag !== "Failed") return
			assert.strictEqual(outcome.scan.status, "failed")
			assert.strictEqual(outcome.scan.error, "gitleaks exited 2: fatal: bad object")
			// A failed scan is not a base: the next one reads the whole history again.
			yield* TestClock.adjust("1 minute")
			h.gitleaks = (options) =>
				Effect.succeed(secretOutput(options.args[3] === "" ? "full" : "incremental"))
			const retried = yield* scanner.scan(installation, repository, "push")
			assert.strictEqual(retried._tag, "Scanned")
			assert.strictEqual(h.calls.at(-2)?.args[0], "")
		}).pipe(Effect.provide(layerFor(h)))
	})

	it.effect("fails a scan whose report was cut at the output bound rather than storing part of it", () => {
		const h = harness()
		h.trivy = () =>
			Effect.succeed({ ...trivyOutput, stdout: Str.slice(0, 200)(trivyOutput.stdout), truncated: true })
		return Effect.gen(function* () {
			const scanner = yield* RepoScanner
			const outcome = yield* scanner.scan(installation, repository, "push")
			assert.strictEqual(outcome._tag, "Failed")
			if (outcome._tag !== "Failed") return
			assert.include(outcome.scan.error ?? "", "larger than")
			assert.deepStrictEqual(yield* findingsOf("misconfiguration"), [])
		}).pipe(Effect.provide(layerFor(h)))
	})

	it.effect("records a scanner that ran out of time", () => {
		const h = harness()
		h.gitleaks = () =>
			Effect.fail(
				new SandboxTimeoutError({
					implementation: REPO_SANDBOX_IMPLEMENTATION,
					maxWallTime: Duration.seconds(330),
				}),
			)
		return Effect.gen(function* () {
			const scanner = yield* RepoScanner
			const outcome = yield* scanner.scan(installation, repository, "push")
			assert.strictEqual(outcome._tag, "Failed")
			if (outcome._tag !== "Failed") return
			assert.strictEqual(outcome.scan.error, "gitleaks could not run: it ran past 330s")
		}).pipe(Effect.provide(layerFor(h)))
	})
})

describe("RepoScanSinkLive", () => {
	const job: RepoScanJob = {
		kind: "repo-scan",
		provider: "github",
		externalInstallationId: "42",
		externalRepoId: "7",
		trigger: "push",
	}
	const pending = () =>
		Effect.fail(
			new SandboxSpawnError({
				implementation: REPO_SANDBOX_IMPLEMENTATION,
				command: "sh",
				message: "still cloning",
				cause: new SandboxRunCheckoutPending({ message: "Preparing a checkout" }),
			}),
		)

	it.effect("retries later while the sandbox is still cloning, a bounded number of times", () => {
		const h = harness()
		h.gitleaks = pending
		return Effect.gen(function* () {
			const sink = yield* RepoScanSink
			yield* sink.onScanRequested(installation, repository, job)
			assert.deepStrictEqual(h.sent, [{ job: { ...job, checkoutWaits: 1 }, delaySeconds: 120 }])
			yield* TestClock.adjust("1 minute")
			yield* sink.onScanRequested(installation, repository, {
				...job,
				checkoutWaits: MAX_CHECKOUT_WAITS,
			})
			assert.strictEqual(h.sent.length, 1)
			const [failed] = yield* Effect.flatMap(RepoScanStore, (store) =>
				store.latestScans({ orgId: repository.orgId }),
			)
			assert.strictEqual(failed?.status, "failed")
		}).pipe(Effect.provide(layerFor(h)))
	})
})
