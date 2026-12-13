import {
	type CommitUpsertInput,
	GitCommitSha,
	type VcsInstallationSyncReason,
	type VcsSyncJob,
} from "@maple/domain/http"
import { Number as N, Effect, Schema, String as Str, Array as Arr } from "effect"
import { QUEUE_MESSAGE_LIMIT_BYTES } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { timestampMs } from "@maple/backend/platform/time"
import { GITHUB_PROVIDER as PROVIDER } from "./github-connection"
import { finiteOrNull, githubAvatarUrl } from "./github-provider-values"
import { parsePayload } from "./github-webhook-payload"

// GitHub allows up to 2048 commits per push delivery and commit messages are
// unbounded, so neither a single inline job nor a fixed commit *count* can
// guarantee staying under the queue's message cap (a squash/merge commit alone
// can carry a multi-KB message). So commits are packed into jobs by encoded byte
// size, reserving headroom below the cap (QUEUE_MESSAGE_LIMIT_BYTES, owned by the
// queue layer) for the job envelope and the queue's own serialization. Pushes are
// independent and idempotent (commits upsert by unique index), so splitting across
// jobs is safe and order-independent.
const PUSH_JOB_MAX_BYTES = N.subtract(QUEUE_MESSAGE_LIMIT_BYTES, 16_384) // 16 KB reserve ⇒ 112 KB target

const PushAuthor = Schema.Struct({
	name: Schema.optionalKey(Schema.NullOr(Schema.String)),
	email: Schema.optionalKey(Schema.NullOr(Schema.String)),
	username: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const PushCommit = Schema.Struct({
	id: GitCommitSha,
	message: Schema.String,
	timestamp: Schema.optionalKey(Schema.String),
	url: Schema.String,
	author: Schema.optionalKey(PushAuthor),
})

const PushPayload = Schema.Struct({
	ref: Schema.String,
	repository: Schema.Struct({
		id: Schema.Number,
		owner: Schema.Struct({
			login: Schema.optionalKey(Schema.String),
			name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	}),
	installation: Schema.Struct({ id: Schema.Number }),
	// GitHub sets `forced: true` for a force-push (rebase / history rewrite).
	forced: Schema.optionalKey(Schema.Boolean),
	commits: Schema.optionalKey(Schema.Array(PushCommit)),
})

const InstallationPayload = Schema.Struct({
	action: Schema.String,
	installation: Schema.Struct({ id: Schema.Number }),
})

// `create` / `delete` events: a branch (or tag) was created/deleted. `ref` is the
// bare name (NOT refs/heads/…); `ref_type` distinguishes a branch from a tag.
const RefEventPayload = Schema.Struct({
	ref: Schema.String,
	ref_type: Schema.String,
	repository: Schema.Struct({ id: Schema.Number }),
	installation: Schema.Struct({ id: Schema.Number }),
})

const decodePush = Schema.decodeUnknownEffect(PushPayload)
const decodeInstallationEvent = Schema.decodeUnknownEffect(InstallationPayload)
const decodeRefEvent = Schema.decodeUnknownEffect(RefEventPayload)
const JsonText = Schema.fromJsonString(Schema.Unknown)
const encodeJsonSync = Schema.encodeSync(JsonText)
const encodeJson = Schema.encodeEffect(JsonText)

const installationReason = (action: string): VcsInstallationSyncReason | null => {
	switch (action) {
		case "created":
			return "created"
		case "unsuspend":
			return "unsuspend"
		case "suspend":
			return "suspend"
		case "deleted":
			return "deleted"
		default:
			return null
	}
}

/**
 * Greedily pack commits into slices whose job stays under PUSH_JOB_MAX_BYTES. Every commit
 * lands in a slice (guaranteed progress), and the result always holds at least one slice.
 */
const packCommits = (
	commits: ReadonlyArray<CommitUpsertInput>,
	envelopeBytes: number,
): Array<Array<CommitUpsertInput>> => {
	const slices: Array<Array<CommitUpsertInput>> = []
	let slice: CommitUpsertInput[] = []
	let sliceBytes = envelopeBytes
	for (const c of commits) {
		const commitBytes = N.increment(Buffer.byteLength(encodeJsonSync(c))) // +1: array comma
		if (slice.length > 0 && N.sum(sliceBytes, commitBytes) > PUSH_JOB_MAX_BYTES) {
			slices.push(slice)
			slice = []
			sliceBytes = envelopeBytes
		}
		slice.push(c)
		sliceBytes = N.sum(sliceBytes, commitBytes)
	}
	slices.push(slice)
	return slices
}

export const mapPush = (raw: unknown, now: number) =>
	Effect.gen(function* () {
		const payload = yield* parsePayload("push", decodePush(raw))
		const externalInstallationId = String(payload.installation.id)
		const externalRepoId = String(payload.repository.id)
		yield* Effect.annotateCurrentSpan({
			"vcs.provider.installation_id": externalInstallationId,
			"vcs.repository.external_id": externalRepoId,
			"vcs.push.forced": payload.forced ?? false,
		})
		if (!Str.startsWith("refs/heads/")(payload.ref)) {
			// Tag pushes and other non-branch refs aren't synced.
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "skipped",
				"vcs.webhook.skip_reason": "non_branch_ref",
			})
			return []
		}
		const branch = Str.slice("refs/heads/".length)(payload.ref)
		yield* Effect.annotateCurrentSpan({ "vcs.push.branch": branch })
		// A force-push rewrote history; the commit payload is unreliable, so don't
		// ship it. Emit a single marker job and let the orchestrator re-walk the
		// branch (if it's one we sync) instead of ingesting the payload. Keeps the
		// rewrite handling in one place and avoids splitting commits we'd discard.
		if (payload.forced) {
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "handled",
				"vcs.webhook.skip_reason": "force_push_marker",
			})
			const job: VcsSyncJob = {
				kind: "push",
				provider: PROVIDER,
				externalInstallationId,
				externalRepoId,
				branch,
				forced: true,
				commits: [],
			}
			return [job]
		}
		const commits: ReadonlyArray<CommitUpsertInput> = Arr.map(payload.commits ?? [], (c) => {
			const ts = c.timestamp ? finiteOrNull(timestampMs(c.timestamp)) : null
			return {
				sha: c.id,
				message: c.message,
				authorName: c.author?.name ?? null,
				authorEmail: c.author?.email ?? null,
				authorLogin: c.author?.username ?? null,
				// Push payloads carry only a committer username — no avatar URL —
				// so derive one from the login (see githubAvatarUrl) instead of
				// leaving it null and patching it up in the dashboard.
				authorAvatarUrl: githubAvatarUrl(c.url, c.author?.username ?? null),
				authoredAt: ts,
				committedAt: ts ?? now,
				htmlUrl: c.url,
			}
		})
		yield* Effect.annotateCurrentSpan({ "vcs.push.commit_count": commits.length })
		if (commits.length === 0) {
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "skipped",
				"vcs.webhook.skip_reason": "no_commits",
			})
			return []
		}
		// A push is best-effort enrichment only — the per-branch commit backfill
		// remains the authoritative source for a repo's commit history.
		const makeJob = (slice: ReadonlyArray<CommitUpsertInput>): VcsSyncJob => ({
			kind: "push",
			provider: PROVIDER,
			externalInstallationId,
			externalRepoId,
			branch,
			commits: slice,
		})
		// Greedily pack commits into jobs that each stay under the queue cap.
		// The JSON byte length is a conservative proxy for the wire size
		// (CommitUpsertInput encodes 1:1, and the queue's v8 serialization is no
		// larger for this string-heavy shape). Each commit is always placed in a
		// job (guaranteed progress), so a lone commit bigger than the budget — a
		// pathologically huge message, which the branch's commit backfill re-fetches
		// in full anyway — gets its own job rather than stalling the loop.
		// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
		const envelopeJson = yield* encodeJson(makeJob([])).pipe(Effect.orDie)
		const jobs = Arr.map(packCommits(commits, Buffer.byteLength(envelopeJson)), makeJob)
		yield* Effect.annotateCurrentSpan({
			"vcs.webhook.outcome": "handled",
			"vcs.webhook.jobs": jobs.length,
		})
		return jobs
	})

const mapInstallationEvent =
	(event: string, reasonFor: (action: string) => VcsInstallationSyncReason | null) =>
	(raw: unknown, audited: boolean) =>
		Effect.gen(function* () {
			const payload = yield* parsePayload(event, decodeInstallationEvent(raw))
			const externalInstallationId = String(payload.installation.id)
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.action": payload.action,
				"vcs.provider.installation_id": externalInstallationId,
			})
			const reason = reasonFor(payload.action)
			if (!reason) {
				// No sync for this action, but the audit log may still keep it.
				yield* Effect.annotateCurrentSpan(
					audited
						? { "vcs.webhook.outcome": "handled", "vcs.webhook.audit_only": true }
						: {
								"vcs.webhook.outcome": "skipped",
								"vcs.webhook.skip_reason": "unhandled_action",
							},
				)
				return []
			}
			yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
			const job: VcsSyncJob = {
				kind: "installation-sync",
				provider: PROVIDER,
				externalInstallationId,
				reason,
			}
			return [job]
		})

export const mapInstallation = mapInstallationEvent("installation", installationReason)
export const mapInstallationRepositories = mapInstallationEvent("installation_repositories", (action) =>
	action === "added" ? "repositories_added" : action === "removed" ? "repositories_removed" : null,
)
// A repository made public or private re-lists the installation's repositories, so the stored
// visibility (which decides what a pull request review may read) follows it at once.
export const mapRepositoryVisibility = mapInstallationEvent("repository", (action) =>
	action === "publicized" || action === "privatized" ? "repositories_added" : null,
)

// `create`/`delete` (ref_type=branch) → one branch-event job; tags are ignored.
// The branch table mutates directly in the orchestrator (no GitHub call).
export const mapRefEvent = (action: "created" | "deleted") => (raw: unknown) =>
	Effect.gen(function* () {
		const payload = yield* parsePayload(action === "created" ? "create" : "delete", decodeRefEvent(raw))
		const externalInstallationId = String(payload.installation.id)
		const externalRepoId = String(payload.repository.id)
		yield* Effect.annotateCurrentSpan({
			"vcs.provider.installation_id": externalInstallationId,
			"vcs.repository.external_id": externalRepoId,
		})
		if (payload.ref_type !== "branch") {
			yield* Effect.annotateCurrentSpan({
				"vcs.webhook.outcome": "skipped",
				"vcs.webhook.skip_reason": "non_branch_ref_event",
			})
			return []
		}
		yield* Effect.annotateCurrentSpan({
			"vcs.webhook.outcome": "handled",
			"vcs.push.branch": payload.ref,
		})
		const job: VcsSyncJob = {
			kind: "branch-event",
			provider: PROVIDER,
			externalInstallationId,
			externalRepoId,
			action,
			branch: payload.ref,
		}
		return [job]
	})
