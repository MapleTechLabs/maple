// GitHub's card: audit categories, refresh, tracked branch changes and the backfill poll, repository
// deletes, the 3 s status poll and the 10 s window after a branch change.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { VcsRepositoryId } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { RetryStatuses } from "../hub-messages"
import { GithubCardMessage as Msg } from "./github"
import {
	auditCategoryOf,
	DeleteGithubRepository,
	SetGithubAuditCategory,
	SetGithubTrackedBranch,
} from "./github-model"

import { argsOf, CONNECTED, given, run, statusOf, story } from "./github-scene"
import { GITHUB_STATUSES, REPO_OLD, REPO_SHOP } from "./github-states"

const role = HtmlLocator.role
const repoId = Schema.decodeSync(VcsRepositoryId)
const SHOP = repoId(REPO_SHOP)
const FAILURE = toLoadFailure("x")

const keysOf = (subscriptions: ReadonlyArray<string>, name: string) =>
	Arr.filter(subscriptions, Str.startsWith(`${name}:`))

describe("GitHub audit categories", () => {
	it("lists the categories with their defaults and saves one at a time", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const view = yield* given(CONNECTED)
					view.expect(role("switch", { name: "Force pushes" })).toHaveAttribute(
						"aria-checked",
						"true",
					)
					view.expect(role("switch", { name: "Security alerts" })).toHaveAttribute(
						"aria-checked",
						"false",
					)
					view.expect(role("switch", { name: "Refused pushes" })).toHaveAttribute(
						"aria-checked",
						"true",
					)
					view.expect(Locator.text("8 of 14 categories")).toExist()
					view.click(role("switch", { name: "Security alerts" })).expectExact(
						SetGithubAuditCategory,
					)
					expect(argsOf(view)).toEqual([{ id: "securityAlerts", enabled: true }])
					view.expect(role("switch", { name: "Security alerts" })).toHaveAttribute(
						"aria-checked",
						"true",
					)
					view.expect(role("switch", { name: "Security alerts" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					view.fail(SetGithubAuditCategory, FAILURE)
					view.resolve(ShowToast, Component.noop)
					view.resolve(RetryStatuses, Component.noop)
					const s = yield* story(CONNECTED)
					s.send(Msg.ToggledAuditCategory({ id: "securityAlerts" })).expectExact(
						SetGithubAuditCategory,
					)
					s.keepPending(SetGithubAuditCategory)
					// A second click on it waits; another category still saves.
					s.send(Msg.ToggledAuditCategory({ id: "securityAlerts" }))
					expect(s.pending).toHaveLength(1)
					s.send(Msg.ToggledAuditCategory({ id: "forks" }))
					expect(s.pending).toHaveLength(2)
					// A failed write puts the switch back and re-reads.
					s.fail(SetGithubAuditCategory, FAILURE)
					expect(auditCategoryOf(s.model, statusOf(CONNECTED), "securityAlerts")).toBe(false)
					expect(argsOf(s)).toContainEqual({ names: ["github"] })
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					// A saved one holds until its re-read lands, then the server's value shows.
					s.resolve(SetGithubAuditCategory, Component.noop)
					expect(s.model.auditCategories).toMatchObject([{ id: "forks", isSaving: true }])
					s.loaded("status", GITHUB_STATUSES.connected)
					expect(s.model.auditCategories).toEqual([])
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("GitHub repositories", () => {
	it("another branch confirms first, saves, then polls the backfill for 10 s; the current one just closes", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					s.send(Msg.ChangedBranchOpen({ repoId: SHOP, open: true }))
					s.send(Msg.ClickedBranch({ repoId: SHOP, branch: "main" }))
					expect(s.model.branchRepo).toBe(null)
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ChangedBranchOpen({ repoId: SHOP, open: true }))
					s.send(Msg.ClickedBranch({ repoId: SHOP, branch: "release" }))
					expect(s.model.pendingBranch).toEqual({ repoId: SHOP, branch: "release" })
					expect(s.model.isBranchDialogOpen).toBe(true)
					s.send(Msg.ConfirmedBranch()).expectExact(SetGithubTrackedBranch)
					expect(argsOf(s)).toEqual([{ repoId: SHOP, branch: "release" }])
					s.keepPending(SetGithubTrackedBranch)
					// Escape waits for the save; the dialog stays, its confirm pending.
					s.send(Msg.ClosedBranchDialog())
					expect(s.model.isBranchDialogOpen).toBe(true)
					s.resolve(SetGithubTrackedBranch, true)
					expect(s.model.isBranchDialogOpen).toBe(false)
					expect(s.model.branchRepo).toBe(null)
					expect(s.model.isForcePolling).toBe(true)
					expect(argsOf(s)).toEqual([
						{
							type: "success",
							title: "Now tracking release, re-syncing commits…",
							description: "",
						},
						{ names: ["github"] },
					])
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					expect(keysOf(s.subscriptions, "github-force-poll")).toEqual(["github-force-poll:1"])
					expect(keysOf(s.subscriptions, "github-poll")).toEqual(['github-poll:"on"'])
					// The window's end, one last read, then the poll stops; a stale end is ignored.
					s.send(Msg.EndedForcePoll({ version: 0 }))
					expect(s.model.isForcePolling).toBe(true)
					s.send(Msg.EndedForcePoll({ version: 1 }))
					expect(s.model.isForcePolling).toBe(false)
					expect(keysOf(s.subscriptions, "github-force-poll")).toEqual(["github-force-poll:0"])
					expect(keysOf(s.subscriptions, "github-poll")).toEqual(['github-poll:""'])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a removed repository's delete confirms once; Escape waits; success toasts and re-reads", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const view = yield* given({ status: "many" })
					view.click(role("button", { name: "Delete" }))
					view.expect(Locator.text("Delete repository from Maple?")).toExist()
					const s = yield* story({ status: "many" })
					s.send(Msg.ClickedRepoDelete({ repoId: repoId(REPO_OLD) }))
					s.send(Msg.ConfirmedRepoDelete()).expectExact(DeleteGithubRepository)
					s.keepPending(DeleteGithubRepository)
					s.send(Msg.ClosedRepoDelete())
					s.send(Msg.ConfirmedRepoDelete())
					expect(s.model.isDeleteOpen).toBe(true)
					expect(s.pending).toHaveLength(1)
					s.resolve(DeleteGithubRepository, Component.noop)
					expect(s.model.isDeleteOpen).toBe(false)
					expect(argsOf(s)).toEqual([
						{ type: "success", title: "Deleted acme-shop/legacy from Maple", description: "" },
						{ names: ["github"] },
					])
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
