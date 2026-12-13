#!/usr/bin/env bun
/**
 * Tear down whole PR-preview stages whose PR is closed or lost its `preview` label.
 *
 *   bun scripts/preview-stage-orphan-sweep.ts [--dry-run]
 *
 * A PR-preview stage `pr-<n>` spans Cloudflare (Workers, Queues, Hyperdrive, R2), a Neon
 * branch and an AWS stack (ingest + Electric on ECS, ALBs, VPC, secrets, S3). The
 * close-event teardown is best-effort (see cleanup-preview-orphans.yml), and the
 * Cloudflare-only sibling sweeps never reach AWS: closed PR #937's AWS stack kept running.
 *
 * Candidate PRs come from three name-pinned markers:
 *   - Workers named `maple-<base>-pr-<n>` (packages/infra/src/cloudflare/stage.ts),
 *   - Neon branches named `pr-<n>` in NEON_PROJECT_ID (alchemy.run.ts, declarePreviewDb),
 *   - R2 buckets named `maple-replay-blobs-pr-<n>`, which alchemy RETAINS on destroy
 *     (packages/infra/src/cloudflare/replay-blobs.ts), so every deployed stage keeps one.
 * For each PR the GitHub API affirmatively reports retired (unknown/live → keep), it runs
 * `alchemy destroy --yes --stage pr-<n>`, then deletes the Neon branch and empties and
 * deletes the R2 bucket. If the destroy fails, the branch and bucket stay so the next run
 * rediscovers the stage and retries. Stages run one at a time; a failure does not stop
 * the rest, but the run exits non-zero.
 *
 * Runs BEFORE the Worker/Hyperdrive sweeps: alchemy destroy wants its resources present.
 * Needs `bun run alchemy:build-deps` once beforehand, and the alchemy deploy env
 * (Infisical secrets, AWS OIDC credentials, AWS_ACCOUNT_ID).
 *
 * Auth: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, NEON_API_KEY + NEON_PROJECT_ID
 * (both optional: without them that marker is skipped), GITHUB_REPOSITORY +
 * GITHUB_TOKEN/GH_TOKEN for the PR-state gate.
 */

import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { Number as Num, Option, Schema, Array as Arr } from "effect"
import { parsePreviewResourceName } from "../packages/infra/src/cloudflare/stage.ts"
import { fetchPreviewState, hasActivePreviewRun, hasPrStateCredentials } from "./lib/pr-state.ts"

const FAILURE = 1
const DRY_RUN = process.argv.includes("--dry-run")
const REPO_ROOT = join(import.meta.dirname, "..")
const DESTROY_TIMEOUT_MS = Num.multiply(Num.multiply(30, 60), 1000)

// JSON.stringify printed "undefined" for an absent field; keep that in diagnostics.
const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const showJson = (value: unknown): string => Option.getOrElse(encodeJson(value), () => String(value))

const fail = (message: string): never => {
	console.error(`✗ ${message}`)
	process.exit(FAILURE)
}

const requireEnv = (key: string): string => {
	const value = process.env[key]?.trim()
	if (!value) {
		return fail(`Missing required env: ${key}`)
	}
	return value
}

const NEON_BRANCH_PATTERN = /^pr-(\d+)$/

/** A preview's replay bucket (`resolveWorkerName("replay-blobs", ...)`): its PR number, or `None`. */
const replayBucketPr = (name: string): Option.Option<string> =>
	Option.flatMap(parsePreviewResourceName(name), ({ base, prNumber }) =>
		base === "replay-blobs" ? Option.some(prNumber) : Option.none(),
	)

interface WorkerScript {
	readonly id?: string
}

interface R2Bucket {
	readonly name?: string
}

interface R2Object {
	readonly key?: string
}

interface NeonBranch {
	readonly id?: string
	readonly name?: string
}

const cfRequest = async (
	token: string,
	path: string,
	init?: Omit<RequestInit, "headers">,
): Promise<{ ok: boolean; status: number; result: unknown; errors: unknown }> => {
	const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
		...init,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
	})
	const body = (await response.json().catch(() => ({}))) as {
		success?: boolean
		result?: unknown
		errors?: unknown
	}
	return {
		ok: response.ok && body.success !== false,
		status: response.status,
		result: body.result,
		errors: body.errors,
	}
}

const neonRequest = async (
	apiKey: string,
	path: string,
	init?: Omit<RequestInit, "headers">,
): Promise<{ ok: boolean; status: number; body: unknown }> => {
	const response = await fetch(`https://console.neon.tech/api/v2${path}`, {
		...init,
		headers: {
			Authorization: `Bearer ${apiKey}`,
			Accept: "application/json",
		},
	})
	const body: unknown = await response.json().catch(() => ({}))
	return { ok: response.ok, status: response.status, body }
}

/** PR number → marker names found for it, for the log line. */
type Candidates = Map<string, string[]>

const addCandidate = (candidates: Candidates, prNumber: string, marker: string): void => {
	candidates.set(prNumber, [...(candidates.get(prNumber) ?? []), marker])
}

const listPreviewWorkers = async (token: string, accountId: string, candidates: Candidates) => {
	const listed = await cfRequest(token, `/accounts/${accountId}/workers/scripts`)
	if (!listed.ok) {
		fail(`Could not list Worker scripts (HTTP ${listed.status}): ${showJson(listed.errors)}`)
	}
	// A success response whose `result` isn't an array means the API shape
	// changed under us: fail loudly rather than green-no-op'ing the safety net.
	if (!Arr.isArray(listed.result)) {
		fail(`Unexpected Worker list response shape (result is ${typeof listed.result}, expected array)`)
	}
	const scripts = listed.result as ReadonlyArray<WorkerScript>
	let matched = 0
	for (const script of scripts) {
		const preview = parsePreviewResourceName(script.id ?? "")
		if (Option.isNone(preview)) continue
		matched = Num.increment(matched)
		addCandidate(candidates, preview.value.prNumber, script.id as string)
	}
	console.log(`Found ${scripts.length} Worker script(s), ${matched} maple-*-pr-*`)
}

const listReplayBuckets = async (token: string, accountId: string, candidates: Candidates) => {
	const listed = await cfRequest(
		token,
		`/accounts/${accountId}/r2/buckets?name_contains=maple-replay-blobs-pr-&per_page=1000`,
	)
	if (!listed.ok) {
		fail(`Could not list R2 buckets (HTTP ${listed.status}): ${showJson(listed.errors)}`)
	}
	const buckets = (listed.result as { buckets?: unknown } | undefined)?.buckets
	if (!Arr.isArray(buckets)) {
		fail(`Unexpected R2 bucket list response shape (result.buckets is ${typeof buckets}, expected array)`)
	}
	let matched = 0
	for (const bucket of buckets as ReadonlyArray<R2Bucket>) {
		const prNumber = replayBucketPr(bucket.name ?? "")
		if (Option.isNone(prNumber)) continue
		matched = Num.increment(matched)
		addCandidate(candidates, prNumber.value, bucket.name as string)
	}
	console.log(`Found ${matched} maple-replay-blobs-pr-* R2 bucket(s)`)
}

const listNeonBranches = async (
	apiKey: string,
	projectId: string,
	candidates: Candidates,
): Promise<Map<string, string>> => {
	const listed = await neonRequest(apiKey, `/projects/${projectId}/branches`)
	if (!listed.ok) {
		fail(`Could not list Neon branches (HTTP ${listed.status}): ${showJson(listed.body)}`)
	}
	const branches = (listed.body as { branches?: ReadonlyArray<NeonBranch> }).branches
	if (!Arr.isArray(branches)) {
		fail(`Unexpected Neon branch list response shape (branches is ${typeof branches}, expected array)`)
	}
	// PR number → branch id, for the delete after destroy.
	const branchIdByPr = new Map<string, string>()
	for (const branch of branches ?? []) {
		const prNumber = NEON_BRANCH_PATTERN.exec(branch.name ?? "")?.[1]
		if (prNumber === undefined || !branch.id) continue
		branchIdByPr.set(prNumber, branch.id)
		addCandidate(candidates, prNumber, `neon:${branch.name}`)
	}
	console.log(`Found ${branches?.length ?? 0} Neon branch(es), ${branchIdByPr.size} pr-*`)
	return branchIdByPr
}

const destroyStage = (prNumber: string): boolean => {
	const stage = `pr-${prNumber}`
	console.log(`… alchemy destroy --stage ${stage}`)
	const result = spawnSync(
		join(REPO_ROOT, "node_modules/.bin/alchemy"),
		["destroy", "--yes", "--stage", stage],
		{
			cwd: REPO_ROOT,
			env: { ...process.env, PR_NUMBER: prNumber },
			stdio: "inherit",
			timeout: DESTROY_TIMEOUT_MS,
		},
	)
	if (result.error) {
		console.log(`✗ alchemy destroy --stage ${stage} did not run: ${result.error.message}`)
		return false
	}
	if (result.status !== 0) {
		console.log(`✗ alchemy destroy --stage ${stage} exited ${result.status ?? result.signal}`)
		return false
	}
	return true
}

const deleteNeonBranch = async (apiKey: string, projectId: string, branchId: string): Promise<boolean> => {
	const removed = await neonRequest(apiKey, `/projects/${projectId}/branches/${branchId}`, {
		method: "DELETE",
	})
	if (!removed.ok && removed.status !== 404) {
		console.log(`✗ Neon branch delete failed (HTTP ${removed.status}): ${showJson(removed.body)}`)
		return false
	}
	return true
}

/** R2 refuses to delete a non-empty bucket, so delete objects page by page first. */
const emptyAndDeleteBucket = async (token: string, accountId: string, bucket: string): Promise<boolean> => {
	const objectsPath = `/accounts/${accountId}/r2/buckets/${bucket}/objects`
	let deleted = 0
	// Each pass re-lists from the start: deleted keys drop out, so no cursor is needed.
	for (let page = 0; page < 10_000; page = Num.increment(page)) {
		const listed = await cfRequest(token, `${objectsPath}?per_page=1000`)
		if (listed.status === 404) return true
		if (!listed.ok || !Arr.isArray(listed.result)) {
			console.log(
				`✗ could not list objects in ${bucket} (HTTP ${listed.status}): ${showJson(listed.errors)}`,
			)
			return false
		}
		const keys = Arr.filter(
			Arr.map(listed.result as ReadonlyArray<R2Object>, (object) => object.key ?? ""),
			(key) => key.length > 0,
		)
		if (keys.length === 0) break
		const removed = await cfRequest(token, objectsPath, { method: "DELETE", body: showJson(keys) })
		if (!removed.ok) {
			console.log(
				`✗ could not delete objects in ${bucket} (HTTP ${removed.status}): ${showJson(removed.errors)}`,
			)
			return false
		}
		deleted = Num.sum(deleted, keys.length)
	}
	if (deleted > 0) console.log(`… deleted ${deleted} object(s) from ${bucket}`)
	const removed = await cfRequest(token, `/accounts/${accountId}/r2/buckets/${bucket}`, {
		method: "DELETE",
	})
	if (!removed.ok && removed.status !== 404) {
		console.log(`✗ bucket delete failed (HTTP ${removed.status}): ${showJson(removed.errors)}`)
		return false
	}
	return true
}

const main = async (): Promise<void> => {
	// Same guard as the sibling sweeps: without the PR-state gate every stage
	// resolves to "unknown" and the run green-no-ops forever.
	if (!hasPrStateCredentials()) {
		fail("sweep requires GITHUB_REPOSITORY and GITHUB_TOKEN (or GH_TOKEN) to check PR state")
	}
	const token = requireEnv("CLOUDFLARE_API_TOKEN")
	const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID")
	const neonApiKey = process.env.NEON_API_KEY?.trim()
	const neonProjectId = process.env.NEON_PROJECT_ID?.trim()
	if (DRY_RUN) console.log("Dry run: nothing will be destroyed or deleted")

	const candidates: Candidates = new Map()
	await listPreviewWorkers(token, accountId, candidates)
	await listReplayBuckets(token, accountId, candidates)
	let neonBranchIdByPr = new Map<string, string>()
	if (neonApiKey && neonProjectId) {
		neonBranchIdByPr = await listNeonBranches(neonApiKey, neonProjectId, candidates)
	} else {
		console.log("⚠ NEON_API_KEY / NEON_PROJECT_ID unset: skipping Neon branch discovery and cleanup")
	}

	const prNumbers = [...candidates.keys()].sort((a, b) => Num.subtract(Number(a), Number(b)))
	console.log(
		`Candidate preview stage(s): ${
			Arr.join(
				Arr.map(prNumbers, (n) => `pr-${n}`),
				", ",
			) || "none"
		}`,
	)

	const failures: string[] = []
	for (const prNumber of prNumbers) {
		const stage = `pr-${prNumber}`
		const markers = candidates.get(prNumber) ?? []
		const state = await fetchPreviewState(prNumber)
		if (state === "live") {
			console.log(`… keeping ${stage} (PR #${prNumber} has a live preview)`)
			continue
		}
		if (state === "unknown") {
			console.log(`⚠ skipping ${stage} (PR #${prNumber} state unknown)`)
			continue
		}
		const activeRun = await hasActivePreviewRun(prNumber)
		if (activeRun !== false) {
			console.log(
				`⚠ skipping ${stage} (${activeRun === true ? `a preview run for PR #${prNumber} is active` : "preview runs unknown"})`,
			)
			continue
		}
		const bucket = markers.find((marker) => Option.isSome(replayBucketPr(marker)))
		const branchId = neonBranchIdByPr.get(prNumber)
		console.log(
			`… tearing down ${stage} (PR #${prNumber} is closed or unlabelled; found ${Arr.join(markers, ", ")})`,
		)
		if (DRY_RUN) {
			console.log(
				`  would destroy ${stage}${branchId ? `, delete Neon branch ${branchId}` : ""}${bucket ? `, empty and delete ${bucket}` : ""}`,
			)
			continue
		}
		if (!destroyStage(prNumber)) {
			// Keep the branch and bucket: they are how the next run finds this stage again.
			failures.push(stage)
			continue
		}
		if (branchId && neonApiKey && neonProjectId) {
			console.log(`… deleting Neon branch ${stage} (${branchId})`)
			if (!(await deleteNeonBranch(neonApiKey, neonProjectId, branchId))) {
				failures.push(`neon:${stage}`)
			}
		}
		if (bucket) {
			console.log(`… emptying and deleting R2 bucket ${bucket}`)
			if (!(await emptyAndDeleteBucket(token, accountId, bucket))) {
				failures.push(bucket)
			}
		}
	}

	if (failures.length > 0) {
		fail(`Failed to tear down orphan preview stage(s): ${Arr.join(failures, ", ")}`)
	}
	console.log(DRY_RUN ? "✓ Dry run complete" : "✓ Sweep complete")
}

await main()
