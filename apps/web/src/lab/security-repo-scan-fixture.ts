import { RepoScanFindingId, RepoScanId } from "@maple/domain/repo-scan"
import {
	GitCommitSha,
	type RepoScanFindingsResponse,
	type RepoScanFindingView,
	type RepoScanRepositoriesResponse,
	type RepoScanRepository,
	type RepoScanSummary,
	VcsRepositoryId,
} from "@maple/domain/http"
import { UserId } from "@maple/primitives"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"

// Fixtures for the Secrets and Infrastructure as code pages, for their labs and scene tests.
// Built relative to `now` so relative times read the same. No fixture carries a secret value.

const HOUR = 3_600_000
const DAY = Num.multiply(24, HOUR)

const repositoryId = Schema.decodeSync(VcsRepositoryId)
const scanId = Schema.decodeSync(RepoScanId)
const findingId = Schema.decodeSync(RepoScanFindingId)
const sha = Schema.decodeSync(GitCommitSha)

export const REPOSITORY_IDS = {
	payments: repositoryId("6f1c2d3e-4a5b-4c6d-8e7f-901a2b3c4d5e"),
	infra: repositoryId("7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
	web: repositoryId("8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"),
} as const

const SCAN_IDS = {
	payments: scanId("1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
	infra: scanId("2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"),
	web: scanId("3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f"),
	older: scanId("4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a"),
} as const

const SHAS = {
	payments: sha("4e1d9c2a7b3f8e6d5c4b3a2918f7e6d5c4b3a291"),
	infra: sha("9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b"),
	web: sha("c0ffee1234567890abcdef1234567890abcdef12"),
	added: sha("0123456789abcdef0123456789abcdef01234567"),
} as const

export const FINDING_IDS = {
	awsKey: findingId("a1b2c3d4e5f60718293a4b5c6d7e8f90"),
	stripeKey: findingId("b2c3d4e5f60718293a4b5c6d7e8f90a1"),
	privateKey: findingId("c3d4e5f60718293a4b5c6d7e8f90a1b2"),
	publicBucket: findingId("d4e5f60718293a4b5c6d7e8f90a1b2c3"),
	rootUser: findingId("e5f60718293a4b5c6d7e8f90a1b2c3d4"),
	privileged: findingId("f60718293a4b5c6d7e8f90a1b2c3d4e5"),
	openIngress: findingId("0718293a4b5c6d7e8f90a1b2c3d4e5f6"),
} as const

const scan = (
	id: RepoScanId,
	commitSha: GitCommitSha,
	finishedAt: number,
	counts: Readonly<{ secrets: number; misconfigurations: number }>,
	overrides: Partial<RepoScanSummary> = {},
): RepoScanSummary => ({
	id,
	commitSha,
	ref: "refs/heads/main",
	trigger: "push",
	status: "completed",
	secretMode: "incremental",
	secretStatus: "complete",
	secretCount: counts.secrets,
	misconfigurationCount: counts.misconfigurations,
	error: null,
	startedAt: Num.subtract(finishedAt, 40_000),
	finishedAt,
	...overrides,
})

export const repositoriesOf = (now: number): RepoScanRepositoriesResponse => ({
	scanAvailable: true,
	repositories: [
		{
			id: REPOSITORY_IDS.payments,
			fullName: "acme/payments-api",
			htmlUrl: "https://github.com/acme/payments-api",
			trackedBranch: "main",
			latestScan: scan(SCAN_IDS.payments, SHAS.payments, Num.subtract(now, Num.multiply(2, HOUR)), {
				secrets: 2,
				misconfigurations: 1,
			}),
			openSecrets: 2,
			openMisconfigurations: 1,
		},
		{
			id: REPOSITORY_IDS.infra,
			fullName: "acme/platform-infrastructure",
			htmlUrl: "https://github.com/acme/platform-infrastructure",
			trackedBranch: "main",
			latestScan: scan(
				SCAN_IDS.infra,
				SHAS.infra,
				Num.subtract(now, Num.multiply(5, HOUR)),
				{ secrets: 1, misconfigurations: 3 },
				{ secretMode: "full", trigger: "manual" },
			),
			openSecrets: 0,
			openMisconfigurations: 2,
		},
		{
			id: REPOSITORY_IDS.web,
			fullName: "acme/web",
			htmlUrl: "https://github.com/acme/web",
			trackedBranch: "production",
			latestScan: scan(SCAN_IDS.web, SHAS.web, Num.subtract(now, DAY), {
				secrets: 0,
				misconfigurations: 0,
			}),
			openSecrets: 0,
			openMisconfigurations: 0,
		},
	],
})

const base = (
	now: number,
	repository: Readonly<{
		id: VcsRepositoryId
		fullName: string
		htmlUrl: string
		scan: RepoScanId
		sha: GitCommitSha
	}>,
): Pick<
	RepoScanFindingView,
	| "repositoryId"
	| "repositoryFullName"
	| "repositoryHtmlUrl"
	| "firstSeenScanId"
	| "lastSeenScanId"
	| "firstSeenSha"
	| "lastSeenSha"
	| "fixedScanId"
	| "fixedSha"
	| "statusReason"
	| "statusChangedBy"
	| "statusChangedAt"
	| "createdAt"
	| "updatedAt"
> => ({
	repositoryId: repository.id,
	repositoryFullName: repository.fullName,
	repositoryHtmlUrl: repository.htmlUrl,
	firstSeenScanId: SCAN_IDS.older,
	lastSeenScanId: repository.scan,
	firstSeenSha: SHAS.added,
	lastSeenSha: repository.sha,
	fixedScanId: null,
	fixedSha: null,
	statusReason: null,
	statusChangedBy: null,
	statusChangedAt: null,
	createdAt: Num.subtract(now, Num.multiply(6, DAY)),
	updatedAt: Num.subtract(now, Num.multiply(2, HOUR)),
})

const PAYMENTS = {
	id: REPOSITORY_IDS.payments,
	fullName: "acme/payments-api",
	htmlUrl: "https://github.com/acme/payments-api",
	scan: SCAN_IDS.payments,
	sha: SHAS.payments,
}
const INFRA = {
	id: REPOSITORY_IDS.infra,
	fullName: "acme/platform-infrastructure",
	htmlUrl: "https://github.com/acme/platform-infrastructure",
	scan: SCAN_IDS.infra,
	sha: SHAS.infra,
}

const secret = (
	now: number,
	overrides: Pick<RepoScanFindingView, "id" | "ruleId" | "title" | "severity" | "filePath" | "startLine"> &
		Partial<RepoScanFindingView>,
	repository = PAYMENTS,
): RepoScanFindingView => ({
	...base(now, repository),
	kind: "secret",
	description: null,
	endLine: null,
	commitSha: SHAS.added,
	authoredAt: Num.subtract(now, Num.multiply(40, DAY)),
	fingerprint: `${SHAS.added}:${overrides.filePath}:${overrides.ruleId}:${overrides.startLine ?? 0}`,
	resolution: null,
	resourceType: null,
	resource: null,
	primaryUrl: null,
	status: "open",
	...overrides,
})

const misconfiguration = (
	now: number,
	overrides: Pick<
		RepoScanFindingView,
		"id" | "ruleId" | "title" | "severity" | "filePath" | "startLine" | "resource" | "resourceType"
	> &
		Partial<RepoScanFindingView>,
	repository = INFRA,
): RepoScanFindingView => ({
	...base(now, repository),
	kind: "misconfiguration",
	description: null,
	endLine: null,
	commitSha: null,
	authoredAt: null,
	fingerprint: null,
	resolution: null,
	primaryUrl: `https://avd.aquasec.com/misconfig/${Str.toLowerCase(overrides.ruleId)}`,
	status: "open",
	...overrides,
})

export const secretsOf = (now: number): RepoScanFindingsResponse => ({
	findings: [
		secret(now, {
			id: FINDING_IDS.awsKey,
			ruleId: "aws-access-token",
			title: "AWS access key",
			description:
				"An AWS access key id was committed. It was deleted in a later commit and is still in history.",
			severity: "critical",
			filePath: "config/deploy.env",
			startLine: 3,
		}),
		secret(now, {
			id: FINDING_IDS.stripeKey,
			ruleId: "stripe-access-token",
			title: "Stripe secret key",
			severity: "high",
			filePath: "services/billing/src/client.ts",
			startLine: 18,
			authoredAt: Num.subtract(now, Num.multiply(3, DAY)),
		}),
		secret(
			now,
			{
				id: FINDING_IDS.privateKey,
				ruleId: "private-key",
				title: "Private key",
				severity: "high",
				filePath: "test/fixtures/tls/server.key",
				startLine: 1,
				endLine: 27,
				status: "dismissed",
				statusReason: "Throwaway key for the TLS test fixtures, never used outside CI.",
				statusChangedBy: Schema.decodeSync(UserId)("user_2xLab"),
				statusChangedAt: Num.subtract(now, Num.multiply(4, DAY)),
			},
			INFRA,
		),
	],
})

export const misconfigurationsOf = (now: number): RepoScanFindingsResponse => ({
	findings: [
		misconfiguration(now, {
			id: FINDING_IDS.publicBucket,
			ruleId: "AWS-0086",
			title: "S3 Access block should block public ACL",
			description: "S3 buckets should block public ACLs on buckets and any objects they contain.",
			resolution: "Enable blocking any PUT calls with a public ACL specified.",
			severity: "high",
			filePath: "terraform/storage/assets.tf",
			startLine: 12,
			endLine: 19,
			resource: "aws_s3_bucket.assets",
			resourceType: "terraform",
		}),
		misconfiguration(now, {
			id: FINDING_IDS.openIngress,
			ruleId: "AWS-0107",
			title: "An ingress security group rule allows traffic from /0.",
			resolution: "Set a more restrictive CIDR range.",
			severity: "critical",
			filePath: "terraform/network/security-groups.tf",
			startLine: 41,
			resource: "aws_security_group_rule.ssh",
			resourceType: "terraform",
		}),
		misconfiguration(
			now,
			{
				id: FINDING_IDS.rootUser,
				ruleId: "DS-0002",
				title: "Image user should not be 'root'",
				description: "Running containers with the root user can lead to a container escape.",
				resolution: "Add a USER instruction with a non-root user.",
				severity: "high",
				filePath: "Dockerfile",
				startLine: null,
				resource: null,
				resourceType: "dockerfile",
			},
			PAYMENTS,
		),
		misconfiguration(now, {
			id: FINDING_IDS.privileged,
			ruleId: "KSV-0017",
			title: "Privileged container",
			resolution: "Change 'containers[].securityContext.privileged' to 'false'.",
			severity: "high",
			filePath: "k8s/collector/daemonset.yaml",
			startLine: 22,
			resource: "DaemonSet otel-collector",
			resourceType: "kubernetes",
			status: "fixed",
			fixedScanId: SCAN_IDS.infra,
			fixedSha: SHAS.infra,
		}),
	],
})

export const noRepositories: RepoScanRepositoriesResponse = { scanAvailable: true, repositories: [] }
export const noFindings: RepoScanFindingsResponse = { findings: [] }

/** Every repository scanned clean: the calm state. */
export const cleanRepositoriesOf = (now: number): RepoScanRepositoriesResponse => ({
	scanAvailable: true,
	repositories: Arr.map(repositoriesOf(now).repositories, (repository): RepoScanRepository => ({
		...repository,
		openSecrets: 0,
		openMisconfigurations: 0,
	})),
})

/** Connected but never scanned, and one scan that failed. */
export const unscannedOf = (now: number): RepoScanRepositoriesResponse => {
	const failedScan: RepoScanSummary = scan(
		SCAN_IDS.infra,
		SHAS.infra,
		Num.subtract(now, Num.multiply(5, HOUR)),
		{ secrets: 0, misconfigurations: 0 },
		{
			status: "failed",
			secretMode: null,
			secretStatus: null,
			error: "The sandbox could not clone the repository.",
		},
	)
	return {
		scanAvailable: true,
		repositories: Arr.flatMap(
			repositoriesOf(now).repositories,
			(repository): ReadonlyArray<RepoScanRepository> =>
				repository.id === REPOSITORY_IDS.payments
					? [{ ...repository, latestScan: null, openSecrets: 0, openMisconfigurations: 0 }]
					: repository.id === REPOSITORY_IDS.infra
						? [
								{
									...repository,
									latestScan: failedScan,
									openSecrets: 0,
									openMisconfigurations: 0,
								},
							]
						: [],
		),
	}
}

/** Scans that left history unread: too large to read in time, and more secrets than a scan keeps. */
export const partialScansOf = (now: number): RepoScanRepositoriesResponse => {
	const [payments, infra, web] = repositoriesOf(now).repositories
	const withScan = (
		repository: RepoScanRepository | undefined,
		overrides: Partial<RepoScanSummary>,
	): ReadonlyArray<RepoScanRepository> =>
		repository === undefined || repository.latestScan === null
			? []
			: [{ ...repository, latestScan: { ...repository.latestScan, ...overrides } }]
	return {
		scanAvailable: true,
		repositories: [
			...withScan(payments, {
				secretMode: "full",
				secretStatus: "timed_out",
				error: "The history is too large to scan fully: the secret scan stopped after 420s",
			}),
			...withScan(infra, {
				secretStatus: "truncated",
				error: "312 secrets past the 2000 a scan keeps were left out; the next scan reads these commits again",
			}),
			...withScan(web, {
				secretMode: null,
				secretStatus: "skipped",
				error: "The secret scan was skipped: the last one ran out of time. Scan now tries again.",
			}),
		],
	}
}

/** A deployment without the repository sandbox: results are shown, Scan now is not. */
export const noSandboxOf = (now: number): RepoScanRepositoriesResponse => ({
	...repositoriesOf(now),
	scanAvailable: false,
})
