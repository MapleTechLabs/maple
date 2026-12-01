import { afterEach, assert, describe, it } from "@effect/vitest"
import { GitCommitSha, VcsRepositoryId } from "@maple/domain/http/vcs"
import { OrgId, UserId } from "@maple/primitives"
import { Effect, Layer, Option, Order, Result, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import type { MisconfigurationResult, SecretResult } from "@maple/domain/repo-scan-reports"
import type { RepoScanSecretStatus } from "@maple/domain/repo-scan"
import { RepoScanStore, type RepoScanStoreApi } from "./RepoScanStore"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgA = Schema.decodeSync(OrgId)("org_a")
const orgB = Schema.decodeSync(OrgId)("org_b")
const user = Schema.decodeSync(UserId)("user_a")
const repo = Schema.decodeSync(VcsRepositoryId)("7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70")
const sha = (digit: string) => Schema.decodeSync(GitCommitSha)(Str.repeat(40)(digit))

const withStore = <A, E>(body: (store: RepoScanStoreApi) => Effect.Effect<A, E>) =>
	Effect.gen(function* () {
		const store = yield* RepoScanStore
		return yield* body(store)
	}).pipe(Effect.provide(RepoScanStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer))))

const secret = (file: string, overrides: Partial<SecretResult> = {}): SecretResult => ({
	ruleId: "aws-access-token",
	description: "AWS access key",
	severity: "critical",
	filePath: file,
	startLine: 1,
	endLine: 1,
	commitSha: sha("1"),
	authoredAt: 1_700_000_000_000,
	fingerprint: `${sha("1")}:${file}:aws-access-token:1`,
	...overrides,
})

const misconfig = (
	resource: string,
	overrides: Partial<MisconfigurationResult> = {},
): MisconfigurationResult => ({
	ruleId: "AWS-0086",
	title: "S3 Access block should block public ACL",
	description: "Public access block does not block public ACLs",
	severity: "high",
	filePath: "infra/main.tf",
	startLine: 7,
	endLine: 7,
	resolution: "Enable blocking any PUT calls with a public ACL specified",
	resourceType: "terraform",
	resource,
	primaryUrl: "https://avd.aquasec.com/misconfig/aws-0086",
	...overrides,
})

const scan = (
	store: RepoScanStoreApi,
	commit: string,
	results: {
		readonly secrets?: ReadonlyArray<SecretResult>
		readonly misconfigurations?: ReadonlyArray<MisconfigurationResult>
		readonly complete?: boolean
		readonly orgId?: OrgId
		readonly secretStatus?: RepoScanSecretStatus
		readonly unparsedFiles?: ReadonlyArray<string>
	},
) =>
	Effect.gen(function* () {
		const orgId = results.orgId ?? orgA
		const started = yield* store.startScan({
			orgId,
			repositoryId: repo,
			commitSha: sha(commit),
			ref: "main",
			trigger: "push",
			secretBaseSha: null,
		})
		return yield* store.completeScan({
			orgId,
			scanId: started.id,
			secretMode: "full",
			secretStatus: results.secretStatus ?? "complete",
			secrets: results.secrets ?? [],
			misconfigurations: results.misconfigurations ?? [],
			misconfigurationsComplete: results.complete ?? true,
			unparsedFiles: results.unparsedFiles,
		})
	})

const list = (store: RepoScanStoreApi, kind: "secret" | "misconfiguration", orgId: OrgId = orgA) =>
	store.listFindings({ orgId, kind, repositoryId: repo, limit: 100 })

describe("RepoScanStore", () => {
	it.effect("stores both kinds with their counts on the scan", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const row = yield* scan(store, "a", {
					secrets: [secret("config.ini")],
					misconfigurations: [misconfig("aws_s3_bucket_public_access_block.assets")],
				})
				assert.strictEqual(row.status, "completed")
				assert.strictEqual(row.secretMode, "full")
				assert.strictEqual(row.secretCount, 1)
				assert.strictEqual(row.misconfigurationCount, 1)
				const secrets = yield* list(store, "secret")
				assert.deepStrictEqual(
					Arr.map(secrets, (f) => [f.filePath, f.commitSha, f.severity, f.status]),
					[["config.ini", sha("1"), "critical", "open"]],
				)
				const misconfigs = yield* list(store, "misconfiguration")
				assert.deepStrictEqual(
					Arr.map(misconfigs, (f) => [f.ruleId, f.resource, f.resolution]),
					[
						[
							"AWS-0086",
							"aws_s3_bucket_public_access_block.assets",
							"Enable blocking any PUT calls with a public ACL specified",
						],
					],
				)
				assert.deepStrictEqual(
					Arr.sort(
						Arr.map(yield* store.openCounts({ orgId: orgA }), (c) => `${c.kind}:${c.count}`),
						Str.Order,
					),
					["misconfiguration:1", "secret:1"],
				)
			}),
		),
	)

	it.effect(
		"fixes a misconfiguration the next scan no longer reports, and reopens it when it returns",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					yield* scan(store, "a", { misconfigurations: [misconfig("a"), misconfig("b")] })
					yield* TestClock.adjust("1 second")
					const second = yield* scan(store, "b", { misconfigurations: [misconfig("a")] })
					const afterFix = yield* list(store, "misconfiguration")
					const fixed = Option.getOrUndefined(Arr.findFirst(afterFix, (f) => f.resource === "b"))
					assert.strictEqual(fixed?.status, "fixed")
					assert.strictEqual(fixed?.fixedScanId, second.id)
					assert.strictEqual(fixed?.fixedSha, sha("b"))
					yield* TestClock.adjust("1 second")
					yield* scan(store, "c", { misconfigurations: [misconfig("a"), misconfig("b")] })
					const reopened = Option.getOrUndefined(
						Arr.findFirst(yield* list(store, "misconfiguration"), (f) => f.resource === "b"),
					)
					assert.strictEqual(reopened?.status, "open")
					assert.strictEqual(reopened?.fixedScanId, null)
					assert.strictEqual(reopened?.lastSeenSha, sha("c"))
				}),
			),
	)

	it.effect("keeps a line move on the same finding", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", { misconfigurations: [misconfig("a")] })
				yield* TestClock.adjust("1 second")
				yield* scan(store, "b", {
					misconfigurations: [misconfig("a", { startLine: 30, endLine: 30 })],
				})
				const rows = yield* list(store, "misconfiguration")
				assert.deepStrictEqual(
					Arr.map(rows, (f) => [f.startLine, f.status, f.firstSeenSha]),
					[[30, "open", sha("a")]],
				)
			}),
		),
	)

	it.effect("keeps a triaged misconfiguration's status when it is reported again", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", { misconfigurations: [misconfig("a")] })
				const [finding] = yield* list(store, "misconfiguration")
				assert.isDefined(finding)
				if (finding === undefined) return
				const triaged = yield* store.setFindingStatus({
					orgId: orgA,
					id: finding.id,
					status: "accepted_risk",
					reason: "internal bucket behind a VPC endpoint",
					actor: user,
				})
				assert.strictEqual(triaged.statusChangedBy, user)
				yield* TestClock.adjust("1 second")
				yield* scan(store, "b", { misconfigurations: [misconfig("a")] })
				yield* TestClock.adjust("1 second")
				yield* scan(store, "c", { misconfigurations: [] })
				const [after] = yield* list(store, "misconfiguration")
				assert.strictEqual(after?.status, "accepted_risk")
				assert.strictEqual(after?.statusReason, "internal bucket behind a VPC endpoint")
			}),
		),
	)

	it.effect("never marks a secret fixed: it stays in history until triaged", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", { secrets: [secret("config.ini")] })
				yield* TestClock.adjust("1 second")
				// An incremental scan reads only new commits, so an absent secret is not a removed one.
				yield* scan(store, "b", { secrets: [] })
				const [row] = yield* list(store, "secret")
				assert.strictEqual(row?.status, "open")
			}),
		),
	)

	it.effect("marks nothing fixed from a cut misconfiguration list", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", { misconfigurations: [misconfig("a"), misconfig("b")] })
				yield* TestClock.adjust("1 second")
				yield* scan(store, "b", { misconfigurations: [misconfig("a")], complete: false })
				const statuses = Arr.map(yield* list(store, "misconfiguration"), (f) => f.status)
				assert.deepStrictEqual(statuses, ["open", "open"])
			}),
		),
	)

	it.effect("refuses a second running scan of a repository", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const start = (orgId: OrgId, commit: string) =>
					store.startScan({
						orgId,
						repositoryId: repo,
						commitSha: sha(commit),
						ref: "main",
						trigger: "push",
						secretBaseSha: null,
					})
				const running = yield* start(orgA, "a")
				const second = yield* Effect.result(start(orgA, "b"))
				assert.isTrue(Result.isFailure(second))
				if (Result.isFailure(second))
					assert.strictEqual(second.failure._tag, "@maple/repo-scan/RepoScanAlreadyRunningError")
				// Once it settles, the next one starts.
				yield* store.failScan({ orgId: orgA, scanId: running.id, error: "boom" })
				const next = yield* start(orgA, "b")
				assert.strictEqual(next.status, "running")
			}),
		),
	)

	it.effect("tells misconfigurations without a resource apart by their line", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const dockerfile = (line: number) =>
					misconfig("", {
						ruleId: "DS-0002",
						filePath: "Dockerfile",
						resource: null,
						resourceType: "dockerfile",
						startLine: line,
						endLine: line,
					})
				yield* scan(store, "a", { misconfigurations: [dockerfile(3), dockerfile(9)] })
				const rows = yield* list(store, "misconfiguration")
				assert.deepStrictEqual(
					Arr.sort(
						Arr.map(rows, (f) => f.startLine ?? 0),
						Order.Number,
					),
					[3, 9],
				)
			}),
		),
	)

	it.effect("leaves a file Trivy could not parse open rather than fixed", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", {
					misconfigurations: [
						misconfig("a"),
						misconfig("b", { filePath: "infra/broken.tf" }),
						misconfig("c", { filePath: "infra/gone.tf" }),
					],
				})
				yield* TestClock.adjust("1 second")
				yield* scan(store, "b", {
					misconfigurations: [misconfig("a")],
					unparsedFiles: ["infra/broken.tf"],
				})
				const byFile = Arr.map(
					yield* list(store, "misconfiguration"),
					(f) => `${f.filePath}:${f.status}`,
				)
				assert.deepStrictEqual(Arr.sort(byFile, Str.Order), [
					"infra/broken.tf:open",
					"infra/gone.tf:fixed",
					"infra/main.tf:open",
				])
			}),
		),
	)

	it.effect("reads the next secret base only from a scan that read its whole range", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const complete = yield* scan(store, "a", {})
				yield* TestClock.adjust("1 second")
				const cut = yield* scan(store, "b", { secretStatus: "truncated" })
				assert.strictEqual(cut.secretStatus, "truncated")
				const base = yield* store.latestScan({
					orgId: orgA,
					repositoryId: repo,
					secretStatuses: ["complete"],
				})
				assert.strictEqual(Option.getOrUndefined(base)?.id, complete.id)
			}),
		),
	)

	it.effect("settles a scan once, and reads the latest completed scan for the next base", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const first = yield* scan(store, "a", {})
				yield* TestClock.adjust("1 second")
				const failing = yield* store.startScan({
					orgId: orgA,
					repositoryId: repo,
					commitSha: sha("b"),
					ref: "main",
					trigger: "push",
					secretBaseSha: sha("a"),
				})
				const failed = yield* store.failScan({ orgId: orgA, scanId: failing.id, error: "boom" })
				assert.strictEqual(failed.status, "failed")
				const again = yield* Effect.result(
					store.failScan({ orgId: orgA, scanId: failing.id, error: "x" }),
				)
				assert.isTrue(Result.isFailure(again))
				const latest = yield* store.latestScan({ orgId: orgA, repositoryId: repo })
				assert.strictEqual(Option.getOrUndefined(latest)?.id, first.id)
				const newest = yield* store.latestScan({ orgId: orgA, repositoryId: repo, anyStatus: true })
				assert.strictEqual(Option.getOrUndefined(newest)?.id, failing.id)
				assert.deepStrictEqual(
					Arr.map(yield* store.latestScans({ orgId: orgA }), (row) => row.id),
					[failing.id],
				)
			}),
		),
	)

	it.effect("fails scans left running past the cutoff", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* store.startScan({
					orgId: orgA,
					repositoryId: repo,
					commitSha: sha("a"),
					ref: "main",
					trigger: "push",
					secretBaseSha: null,
				})
				yield* TestClock.adjust("1 hour")
				const failed = yield* store.failAbandonedScans({
					orgId: orgA,
					repositoryId: repo,
					startedBefore: 30 * 60 * 1000,
				})
				assert.strictEqual(failed, 1)
			}),
		),
	)

	it.effect("keeps each org's findings to itself", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", { secrets: [secret("config.ini")], orgId: orgB })
				assert.deepStrictEqual(yield* list(store, "secret"), [])
				const [other] = yield* list(store, "secret", orgB)
				assert.isDefined(other)
				if (other === undefined) return
				assert.isTrue(Option.isNone(yield* store.getFinding({ orgId: orgA, id: other.id })))
				const triage = yield* Effect.result(
					store.setFindingStatus({
						orgId: orgA,
						id: other.id,
						status: "dismissed",
						reason: null,
						actor: user,
					}),
				)
				assert.isTrue(Result.isFailure(triage))
			}),
		),
	)

	it.effect("lists the worst findings first", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", {
					misconfigurations: [
						misconfig("low", { severity: "low" }),
						misconfig("critical", { severity: "critical" }),
						misconfig("medium", { severity: "medium" }),
					],
				})
				assert.deepStrictEqual(
					Arr.map(yield* list(store, "misconfiguration"), (f) => f.severity),
					["critical", "medium", "low"],
				)
			}),
		),
	)
})
