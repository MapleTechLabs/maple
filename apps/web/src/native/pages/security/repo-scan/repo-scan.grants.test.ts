// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Scan now and triage need `security:manage`: a member sees both locked and the page sends
// neither even when asked; a role holding `security:manage` may do both.
import { RepoScanPersistenceError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	FINDING_IDS,
	REPOSITORY_IDS,
	repositoriesOf,
	secretsOf,
} from "../../../../lab/security-repo-scan-fixture"
import { ShowToast } from "../../../app-requests"
import { SECURITY_NOW_MS, securityFixtureEnvelope } from "../fixtures"
import { RepoScanMessage as Msg, RequestRepoScan, UpdateRepoScanFinding } from "./messages"
import { RepoScanPageNoDeps } from "./RepoScanPage"

const NOW = SECURITY_NOW_MS
const FAILURE = toLoadFailure(new RepoScanPersistenceError({ message: "down" }))
const MEMBER = Policy.grantsOf(["org:member"])
const MANAGER: ReadonlyArray<Policy.Permission> = ["security:manage"]
const props = { ...securityFixtureEnvelope("org_grants"), kind: "secret" } as const

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const inRepositories = (locator: Locator.Locator) =>
	Locator.inside(HtmlLocator.role("table", { name: "Repositories" }), locator)

/** The page with every read answered and `grants` held, without a DOM and with one. */
const storied = (grants: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RepoScanPageNoDeps, props)
		s.loaded("grants", grants)
		s.loaded("clock", NOW)
		s.loaded("repositories", repositoriesOf(NOW))
		s.loaded("findings", secretsOf(NOW))
		return s
	})

const scene = (grants: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(RepoScanPageNoDeps, props)
		s.loaded("grants", grants)
		s.loaded("clock", NOW)
		s.loaded("repositories", repositoriesOf(NOW))
		s.loaded("findings", secretsOf(NOW))
		return s
	})

describe("security repository scan grants", () => {
	it("a member sees Scan now locked, and a scan asked for anyway is not sent", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene(MEMBER)
					const scanNow = inRepositories(HtmlLocator.role("button", { name: "Scan now" }))
					s.expect(Locator.and(scanNow, Locator.attr("disabled"))).toHaveCount(
						s.all(scanNow).length,
					)
					const story = yield* storied(MEMBER)
					story.send(Msg.ClickedScanNow({ repositoryId: REPOSITORY_IDS.payments })).expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("a member sees the finding with its triage actions locked and no reason field", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene(MEMBER)
					s.click(Locator.text("AWS access key"))
					s.expect(HtmlLocator.role("button", { name: "Dismiss" })).toBeDisabled()
					s.expect(HtmlLocator.role("button", { name: "Accept risk" })).toBeDisabled()
					s.expect(HtmlLocator.role("textbox", { name: "Reason" })).toBeAbsent()
					const story = yield* storied(MEMBER)
					story.send(Msg.ClickedFinding({ findingId: FINDING_IDS.awsKey }))
					story.send(Msg.ChangedReason({ value: "Rotated" }))
					story.send(Msg.ClickedTriage({ status: "dismissed" })).expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("a role holding security:manage scans and triages", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* storied(MANAGER)
					s.send(Msg.ClickedScanNow({ repositoryId: REPOSITORY_IDS.payments })).expectExact(
						RequestRepoScan,
					)
					s.fail(RequestRepoScan, FAILURE).resolve(ShowToast, Component.noop)
					s.send(Msg.ClickedFinding({ findingId: FINDING_IDS.awsKey }))
					s.send(Msg.ChangedReason({ value: "Rotated" }))
					s.send(Msg.ClickedTriage({ status: "dismissed" }))
					assert.strictEqual(s.model.savingStatus, "dismissed")
					s.fail(UpdateRepoScanFinding, FAILURE).resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
