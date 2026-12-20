import { describe, expect, it } from "vitest"
import { Option, String as Str } from "effect"
import { deliveryTimeMs, githubAuditEvent, githubForcedBranch } from "../github-audit-events"

const RECEIVED_AT = 1_763_000_000_000

const sender = { login: "octocat", id: 1, type: "User" }
const organization = { login: "acme", id: 500 }
const repository = { id: 7, full_name: "acme/api", owner: { login: "acme" } }

const map = (event: string, payload: unknown, deliveryId: string | undefined) =>
	githubAuditEvent({ event, deliveryId, payload, receivedAtMs: RECEIVED_AT })

const mapped = (event: string, payload: unknown) => {
	const result = map(event, payload, "delivery-1")
	if (Option.isNone(result)) throw new Error(`${event} was not mapped`)
	return result.value
}

describe("githubAuditEvent", () => {
	it("records who added a member to the organization, keyed by the delivery", () => {
		{
			const event = mapped("organization", {
				action: "member_added",
				membership: { user: { login: "newhire", id: 22 }, role: "member" },
				organization,
				sender,
				installation: { id: 42, account: { login: "acme" } },
			})
			expect.soft(event).toMatchObject({
				provider: "github",
				providerEventId: "delivery-1",
				account: "acme",
				occurredAtMs: RECEIVED_AT,
				actor: { type: "user", id: "1", name: "octocat" },
				action: "organization.member_added",
				category: "membership",
				outcome: "success",
				target: { type: "user", id: "22", name: "newhire" },
			})
			// The installation block is Maple's own app, the same on every delivery.
			expect.soft(event.raw).not.toHaveProperty("installation")
			expect.soft(event.raw).toHaveProperty("membership")
		}
		{
			// sorts events by what they change
			const categoryOf = (event: string, action: string) =>
				mapped(event, { action, organization, repository, sender }).category
			expect.soft(categoryOf("organization", "renamed")).toBe("configuration")
			expect.soft(categoryOf("member", "edited")).toBe("permission")
			expect.soft(categoryOf("member", "added")).toBe("membership")
			expect.soft(categoryOf("team", "added_to_repository")).toBe("permission")
			expect.soft(categoryOf("team", "created")).toBe("membership")
			expect.soft(categoryOf("repository", "deleted")).toBe("resource")
			expect.soft(categoryOf("repository", "publicized")).toBe("configuration")
			expect.soft(categoryOf("branch_protection_rule", "deleted")).toBe("configuration")
			expect.soft(categoryOf("repository_ruleset", "edited")).toBe("configuration")
			expect.soft(categoryOf("deploy_key", "created")).toBe("credential")
			expect.soft(categoryOf("personal_access_token_request", "approved")).toBe("credential")
			expect.soft(categoryOf("org_block", "blocked")).toBe("permission")
			expect.soft(categoryOf("installation", "deleted")).toBe("permission")
		}
		{
			// counts the repositories an installation lost when there are several
			const event = mapped("installation_repositories", {
				action: "removed",
				repositories_removed: [
					{ id: 1, full_name: "acme/a" },
					{ id: 2, full_name: "acme/b" },
				],
				installation: { id: 42, account: { login: "acme" } },
				sender,
			})
			expect.soft(event.account).toBe("acme")
			expect.soft(event.target).toEqual({ type: "repository", name: "2 repositories" })
		}
		{
			// dates an event by its time-based delivery id, so a redelivery keeps the same time
			// A v1 UUID minted at 2025-11-13T02:13:20.000Z.
			const sentAt = Date.UTC(2025, 10, 13, 2, 13, 20)
			const id = "52e52000-c036-11f0-8000-4c9367dc0958"
			expect.soft(deliveryTimeMs(id, sentAt + 5_000)).toBe(sentAt)
			expect.soft(deliveryTimeMs(id, sentAt + 3_600_000)).toBe(sentAt)
			// Another id kind, or a time far from receipt, falls back to receipt.
			expect.soft(deliveryTimeMs("3f1c2a52-8d1e-4b7a-9c2d-0e5f6a7b8c9d", 1_000)).toBe(1_000)
			// GitHub keeps deliveries three days for redelivery: one redelivered on the last day keeps its time.
			expect.soft(deliveryTimeMs(id, sentAt + 3 * 86_400_000)).toBe(sentAt)
			expect.soft(deliveryTimeMs(id, sentAt + 10 * 86_400_000)).toBe(sentAt + 10 * 86_400_000)
		}
		{
			// records a force push to a branch, keeping the rewritten range but not the commit list
			const commits = Array.from({ length: 400 }, (_, i) => ({
				id: `c${i}`,
				message: Str.repeat(200)("x"),
			}))
			const event = mapped("push", {
				ref: "refs/heads/main",
				before: "aaa111",
				after: "bbb222",
				forced: true,
				commits,
				head_commit: commits[0],
				repository,
				sender,
				installation: { id: 42, account: { login: "acme" } },
			})
			expect.soft(event).toMatchObject({
				account: "acme",
				actor: { type: "user", id: "1", name: "octocat" },
				action: "push.forced",
				category: "resource",
				target: { type: "branch", name: "acme/api: main" },
			})
			expect
				.soft(event.raw)
				.toMatchObject({ ref: "refs/heads/main", before: "aaa111", after: "bbb222" })
			expect.soft(event.raw).not.toHaveProperty("commits")
			expect
				.soft(mapped("push", { ref: "refs/tags/v1.2.0", forced: true, repository, sender }).target)
				.toEqual({
					type: "tag",
					name: "acme/api: v1.2.0",
				})
		}
		{
			// hands the worker a forced branch to check for pull requests, never the default branch
			const repo = { ...repository, name: "api", default_branch: "main" }
			const forced = (event: string, payload: Record<string, unknown>) =>
				githubForcedBranch(event, { forced: true, repository: repo, sender, ...payload })
			expect.soft(forced("push", { ref: "refs/heads/feature/x" })).toEqual(
				Option.some({
					repository: { externalRepoId: "7", owner: "acme", name: "api" },
					branch: "feature/x",
				}),
			)
			expect.soft(Option.isNone(forced("push", { ref: "refs/heads/main" }))).toBe(true)
			expect.soft(Option.isNone(forced("push", { ref: "refs/tags/v1" }))).toBe(true)
			expect
				.soft(Option.isNone(forced("push", { ref: "refs/heads/feature/x", forced: false })))
				.toBe(true)
			expect.soft(Option.isNone(forced("create", { ref: "refs/heads/feature/x" }))).toBe(true)
		}
	})

	it("records branch and tag deletions and creations by their ref type", () => {
		const deleted = mapped("delete", { ref: "release/1.x", ref_type: "branch", repository, sender })
		expect.soft(deleted).toMatchObject({
			action: "delete.branch",
			category: "resource",
			target: { type: "branch", name: "acme/api: release/1.x" },
		})
		expect.soft(mapped("create", { ref: "v2.0.0", ref_type: "tag", repository, sender })).toMatchObject({
			action: "create.tag",
			target: { type: "tag", name: "acme/api: v2.0.0" },
		})

		// keeps a merged pull request and an approval, not the rest of a pull request's life
		const pullRequest = { number: 12, title: "Ship it", merged: true }
		expect
			.soft(mapped("pull_request", { action: "closed", pull_request: pullRequest, repository, sender }))
			.toMatchObject({
				action: "pull_request.merged",
				target: { type: "pull_request", id: "12", name: "acme/api#12" },
			})
		const approved = mapped("pull_request_review", {
			action: "submitted",
			review: { state: "approved" },
			pull_request: pullRequest,
			repository,
			sender,
		})
		expect
			.soft(approved)
			.toMatchObject({ action: "pull_request_review.approved", category: "permission" })
		expect
			.soft(
				mapped("pull_request_review", {
					action: "dismissed",
					pull_request: pullRequest,
					repository,
					sender,
				}).action,
			)
			.toBe("pull_request_review.dismissed")
		const left = (event: string, payload: Record<string, unknown>) =>
			Option.isNone(map(event, { ...payload, repository, sender }, "d"))
		expect
			.soft(left("pull_request", { action: "closed", pull_request: { ...pullRequest, merged: false } }))
			.toBe(true)
		expect.soft(left("pull_request", { action: "opened", pull_request: pullRequest })).toBe(true)
		expect
			.soft(left("pull_request_review", { action: "submitted", review: { state: "commented" } }))
			.toBe(true)

		// records published and deleted releases, not draft edits
		const release = { id: 3, tag_name: "v1.4.0" }
		expect.soft(mapped("release", { action: "deleted", release, repository, sender })).toMatchObject({
			action: "release.deleted",
			target: { type: "release", id: "3", name: "acme/api: v1.4.0" },
		})
		expect
			.soft(Option.isNone(map("release", { action: "created", release, repository, sender }, "d")))
			.toBe(true)
		expect
			.soft(
				Option.isNone(
					map(
						"release",
						{ action: "edited", release: { ...release, draft: true }, repository, sender },
						"d",
					),
				),
			)
			.toBe(true)
		// Unpublishing turns the release back into a draft, and is kept.
		expect
			.soft(
				mapped("release", {
					action: "unpublished",
					release: { ...release, draft: true },
					repository,
					sender,
				}).action,
			)
			.toBe("release.unpublished")

		// records where a repository was forked to
		const fork = mapped("fork", { forkee: { id: 80, full_name: "someone/api" }, repository, sender })
		expect.soft(fork).toMatchObject({
			action: "fork.created",
			category: "data_access",
			target: { type: "repository", id: "80", name: "acme/api to someone/api" },
		})
	})

	it("records deployments by environment, a status by its outcome, and environment approvals", () => {
		const deployment = { id: 5, environment: "production" }
		expect
			.soft(mapped("deployment", { action: "created", deployment, repository, sender }))
			.toMatchObject({
				action: "deployment.created",
				target: { type: "environment", id: "5", name: "acme/api: production" },
			})
		expect
			.soft(
				mapped("deployment_status", {
					action: "created",
					deployment_status: { state: "failure" },
					deployment,
					repository,
					sender,
				}).action,
			)
			.toBe("deployment_status.failure")
		expect
			.soft(
				mapped("deployment_review", {
					action: "rejected",
					workflow_run: { name: "deploy" },
					workflow_job_runs: [{ id: 1, environment: "production" }],
					repository,
					sender,
				}),
			)
			.toMatchObject({
				action: "deployment_review.rejected",
				category: "permission",
				target: { type: "environment", name: "acme/api: production" },
			})
		// A review request, and a deployment still on its way, decide nothing yet.
		const left = (event: string, payload: Record<string, unknown>) =>
			Option.isNone(map(event, { ...payload, repository, sender }, "d"))
		expect.soft(left("deployment_review", { action: "requested", environment: "production" })).toBe(true)
		expect
			.soft(
				left("deployment_status", {
					action: "created",
					deployment_status: { state: "in_progress" },
					deployment,
				}),
			)
			.toBe(true)

		// never stores the credential a secret scanning alert found
		const event = mapped("secret_scanning_alert", {
			action: "created",
			alert: { number: 4, secret_type: "aws_access_key_id", secret: "AKIAEXAMPLESECRET" },
			repository,
			sender,
		})
		expect.soft(event.raw).toMatchObject({ alert: { number: 4, secret_type: "aws_access_key_id" } })
		expect.soft(JSON.stringify(event.raw)).not.toContain("AKIAEXAMPLESECRET")

		// names security alerts by what they found
		expect
			.soft(
				mapped("secret_scanning_alert", {
					action: "created",
					alert: { number: 4, secret_type_display_name: "AWS Access Key ID" },
					repository,
					sender,
				}),
			)
			.toMatchObject({
				action: "secret_scanning_alert.created",
				category: "credential",
				target: { type: "secret_scanning_alert", id: "4", name: "acme/api: AWS Access Key ID #4" },
			})
		expect
			.soft(
				mapped("code_scanning_alert", {
					action: "closed_by_user",
					alert: { number: 9, rule: { id: "js/sql-injection", description: "SQL injection" } },
					repository,
					sender,
				}).target,
			)
			.toEqual({ type: "code_scanning_alert", id: "9", name: "acme/api: SQL injection #9" })
		expect
			.soft(
				mapped("dependabot_alert", {
					action: "dismissed",
					alert: {
						number: 2,
						dependency: { package: { name: "lodash" } },
						security_advisory: { ghsa_id: "GHSA-xxxx" },
					},
					repository,
					sender,
				}).target?.name,
			)
			.toBe("acme/api: lodash GHSA-xxxx #2")
		expect
			.soft(
				mapped("repository_advisory", {
					action: "published",
					repository_advisory: { ghsa_id: "GHSA-yyyy", summary: "Token leak" },
					repository,
					sender,
				}).target,
			)
			.toEqual({ type: "repository_advisory", id: "GHSA-yyyy", name: "acme/api: Token leak" })
	})
})
