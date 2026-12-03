// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Compliance scene tests, on the Effect UI page.
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import {
	ComplianceDisabledError,
	CompliancePersistenceError,
	IntegrationsForbiddenError,
} from "@maple/domain/http"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Effect, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	cisEarlierVersionsPage,
	nothingConnectedControls,
	nothingConnectedSummary,
	partialControlsPage,
	populatedControlsPage,
	populatedSummary,
} from "../../../../lab/security-compliance-fixture"
import { AppRoute, hrefOf } from "../../../../route"
import { securityFixtureEnvelope } from "../fixtures"
import { CompliancePageNoDeps } from "./CompliancePage"
import { ComplianceMessage as Msg, exportFileName, ExportComplianceCsv, RetryCompliance } from "./messages"
import type { Controls, Summary } from "./derive"

const NOW = Date.UTC(2026, 11, 1, 12, 0)
const props = { search: {}, ...securityFixtureEnvelope("org_story") }
const IDLE = { exportState: "idle", exportFramework: null } as const

const expectRun = <E>(steps: Effect.Effect<void, E, Scope.Scope>) =>
	expect(Effect.runPromise(Effect.scoped(steps))).resolves.toBeUndefined()

/** The page drawn with both reads answered. */
const drawn = (summary: Summary, controls: Controls) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(CompliancePageNoDeps, props)
		s.given(IDLE, { summary, controls })
		return s
	})

const failed = (failure: ReturnType<typeof toLoadFailure>) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(CompliancePageNoDeps, props)
		s.loadFailed("summary", failure)
		s.loadFailed("controls", failure)
		return s
	})

const text = (value: string) => Locator.text(value, { exact: false })
const row = (id: RegExp) => HtmlLocator.role("row", { name: id })
const soc2Table = HtmlLocator.role("table", { name: "SOC 2 controls" })

describe("security compliance", () => {
	it("another framework in the URL reads its controls and keeps the summary", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* Story.make(CompliancePageNoDeps, props)
				s.loaded("summary", populatedSummary(NOW))
				s.loaded("controls", populatedControlsPage(NOW))
				s.props({ ...props, search: { framework: "iso27001" } })
				assert.strictEqual(s.queries.summary._tag, "Success")
				s.loaded("controls", populatedControlsPage(NOW))
			}),
		))

	it("while the reads are out, no table shows", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(CompliancePageNoDeps, props)
				s.keepPending("summary").keepPending("controls")
				s.expect(soc2Table).toBeAbsent()
			}),
		))

	it("controls list with their status and evidence linking to the finding pages", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* drawn(populatedSummary(NOW), populatedControlsPage(NOW))
				s.expect(text("not an audit or a certification")).toExist()
				s.expect(row(/CC6\.1/)).toHaveText(/Failing/)
				s.expect(row(/CC6\.1/)).toHaveText(/and 2 more open findings/)
				s.expect(
					HtmlLocator.role("link", { name: "Hardware MFA should be enabled for the root user" }),
				).toHaveAttribute(
					"href",
					hrefOf(
						AppRoute.SecurityCloudFinding({
							search: {
								connection: "8a3c6f1e-6b8f-4e6b-9a1e-2f4c5d6e7f80",
								region: "us-east-1",
								source: "securityhub",
								id: "iam-6",
							},
						}),
					),
				)
				s.expect(
					HtmlLocator.role("link", { name: "Missing org check on the invoice export route" }),
				).toHaveAttribute(
					"href",
					hrefOf(
						AppRoute.SecurityFinding({
							targetId: Schema.decodeSync(SecurityAuditTargetId)(
								"5ec0a0d1-0000-4000-8000-000000000001",
							),
							fingerprint: "authz-bypass",
						}),
					),
				)
				s.expect(
					HtmlLocator.role("link", { name: "undici 6.19.2: Use of insufficiently random values" }),
				).toHaveAttribute(
					"href",
					hrefOf(
						AppRoute.SecurityDependencies({
							search: { repo: "5ec0a0d1-0000-4000-8000-0000000000aa" },
						}),
					),
				)
				s.expect(
					text("More evidence once you: Configure enterprise SSO; Add an alert destination."),
				).toExist()
				s.expect(row(/CC7\.2/)).toHaveText(/GuardDuty is enabled \(supporting, not enough alone\)/)
				s.expect(text("Why CIS AWS shows no evidence yet")).toBeAbsent()
			}),
		))

	it("each framework is a tab linking to its URL, and Compliance sits in the Security rail", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* drawn(populatedSummary(NOW), populatedControlsPage(NOW))
				s.expect(HtmlLocator.role("link", { name: /ISO 27001/ })).toHaveAttribute(
					"href",
					hrefOf(AppRoute.SecurityCompliance({ search: { framework: "iso27001" } })),
				)
				s.expect(HtmlLocator.role("link", { name: "Compliance" })).toHaveAttribute(
					"href",
					hrefOf(AppRoute.SecurityCompliance({ search: {} })),
				)
			}),
		))

	it("says where evidence comes from with nothing connected, and names a source that could not be read", () =>
		expectRun(
			Effect.gen(function* () {
				const empty = yield* drawn(nothingConnectedSummary(NOW), nothingConnectedControls(NOW))
				empty.expect(text("No sources connected yet")).toExist()
				const partial = yield* drawn(populatedSummary(NOW), partialControlsPage(NOW))
				partial.expect(text("Some sources couldn't be read")).toExist()
				partial.expect(text("Cloud accounts could not be read this time")).toExist()
				partial.expect(row(/CC7\.2/)).toHaveText(/Not read this time: Cloud accounts/)
				partial.expect(row(/CC6\.1/)).toHaveText(/Failing/)
			}),
		))

	it("CIS AWS says why it has no evidence when only earlier CIS versions report", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* drawn(populatedSummary(NOW), cisEarlierVersionsPage(NOW))
				s.expect(text("Why CIS AWS shows no evidence yet")).toExist()
				s.expect(text("only CIS AWS v1.2.0 or v1.4.0")).toExist()
			}),
		))

	it("Export CSV saves the shown framework once, and a failed export says so", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* drawn(populatedSummary(NOW), populatedControlsPage(NOW))
				s.click(HtmlLocator.role("button", { name: "Export CSV" })).expectExact(ExportComplianceCsv)
				assert.deepStrictEqual(s.pending[0]?.command.args, { framework: "soc2" })
				// The button holds a spinner and takes no second press while the export runs.
				s.keepPending(ExportComplianceCsv)
					.expect(HtmlLocator.role("button", { name: "Export CSV" }))
					.toBeDisabled()
				s.resolve(ExportComplianceCsv, Msg.CompletedExport({ isSaved: false }))
				s.expect(text("Export failed. Try again.")).toExist()
				assert.strictEqual(exportFileName("cis_aws", NOW), "maple-cis_aws-readiness-2026-12-01.csv")
			}),
		))

	it("a second export while one runs sends nothing", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* Story.make(CompliancePageNoDeps, props)
				s.loaded("summary", populatedSummary(NOW))
				s.loaded("controls", populatedControlsPage(NOW))
				s.send(Msg.ClickedExport()).expectExact(ExportComplianceCsv)
				s.keepPending(ExportComplianceCsv).send(Msg.ClickedExport()).expectExact(ExportComplianceCsv)
				s.resolve(ExportComplianceCsv, Msg.CompletedExport({ isSaved: true }))
				assert.deepStrictEqual(s.model, { exportState: "idle", exportFramework: "soc2" })
			}),
		))

	it("an org outside the rollout is told so, and a viewer without access is told who can open it", () =>
		expectRun(
			Effect.gen(function* () {
				const off = yield* failed(
					toLoadFailure(new ComplianceDisabledError({ message: "Not enabled" })),
				)
				off.expect(text("Compliance is not enabled for this organization")).toExist()
				off.expect(HtmlLocator.role("button", { name: "Try again" })).toBeAbsent()
				const refused = yield* failed(
					toLoadFailure(new IntegrationsForbiddenError({ message: "Missing security:manage" })),
				)
				refused.expect(text("Compliance is visible to org admins and engineers only")).toExist()
			}),
		))

	it("a failed read is an error that retries into the controls", () =>
		expectRun(
			Effect.gen(function* () {
				const s = yield* failed(
					toLoadFailure(new CompliancePersistenceError({ message: "Database unavailable" })),
				)
				s.expect(text("Couldn't load compliance readiness")).toExist()
				s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
				s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryCompliance)
				s.resolve(RetryCompliance, Component.noop)
				s.loaded("summary", populatedSummary(NOW))
				s.loaded("controls", populatedControlsPage(NOW))
				s.expect(soc2Table).toExist()
			}),
		))
})
