import { OrgId } from "@maple/domain"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import {
	ComplianceDisabledError,
	CompliancePersistenceError,
	IntegrationsForbiddenError,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MountNetworkAutoRetry } from "@maple/views/ui/error-state"
import { Array as Arr, Result, Schema } from "effect"
import {
	all,
	Command,
	expect as expectView,
	given,
	Mount,
	nth,
	role,
	scene,
	text,
	withViewInputs,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import {
	cisEarlierVersionsPage,
	nothingConnectedControls,
	nothingConnectedSummary,
	partialControlsPage,
	populatedControlsPage,
	populatedSummary,
} from "../../../lab/security-compliance-fixture"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityComplianceSearch } from "../../../route/search"
import type { PageContext } from "../../contract"
import { ExportCsv, exportFileName, FetchControls, FetchSummary } from "./command"
import { type Controls, Message, type Model, type Summary } from "./model"
import { init, routeChanged, update } from "./update"
import { view as pageView } from "./view"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_acme"),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasSecurityPosture: true,
}
const NOW = Date.UTC(2026, 11, 1, 12, 0)
const routeOf = (search: SecurityComplianceSearch = {}) => AppRoute.SecurityCompliance({ search })
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()

type Failure = ReturnType<typeof toLoadFailure>

const answeredWith = (
	summary: Result.Result<Summary, Failure>,
	controls: Result.Result<Controls, Failure>,
	model: Model = init(routeOf(), context).model,
): Model =>
	Arr.reduce(
		[
			(current: Model) =>
				Message.CompletedFetchSummary({ key: current.summary.key ?? "", result: summary }),
			(current: Model) =>
				Message.CompletedFetchControls({ key: current.controls.key ?? "", result: controls }),
		],
		model,
		(current, toMessage) => pageUpdate(current, toMessage(current)).model,
	)
const loaded = (summary: Summary, controls: Controls) =>
	answeredWith(Result.succeed(summary), Result.succeed(controls))
const failedWith = (failure: Failure) => answeredWith(Result.fail(failure), Result.fail(failure))

const requests = (commands: ReadonlyArray<{ readonly name: string; readonly args?: unknown }>) =>
	Arr.map(commands, ({ name, args }) => ({ name, args }))

describe("security compliance", () => {
	test("opening the page reads the summary and SOC 2's controls once each", () => {
		const opened = init(routeOf(), context)
		const summaryKey = opened.model.summary.key ?? ""
		const controlsKey = opened.model.controls.key ?? ""
		expect(requests(opened.commands ?? [])).toEqual(
			requests([
				FetchSummary({ key: summaryKey }),
				FetchControls({ key: controlsKey, framework: "soc2" }),
			]),
		)
	})

	test("another framework in the URL reads its controls and keeps the summary", () => {
		const model = loaded(populatedSummary(NOW), populatedControlsPage(NOW))
		const next = routeChanged(model, routeOf({ framework: "iso27001" }), context)
		expect(requests(next.commands ?? [])).toEqual(
			requests([FetchControls({ key: next.model.controls.key ?? "", framework: "iso27001" })]),
		)
		expect(next.model.summary).toBe(model.summary)
	})

	test("while the reads are out, no table shows", () => {
		scene(
			{ update: pageUpdate, view },
			given(init(routeOf(), context).model),
			expectView(role("table", { name: "SOC 2 controls" })).toBeAbsent(),
		)
	})

	test("controls list in one table with their status and evidence linking to the finding pages", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedSummary(NOW), populatedControlsPage(NOW))),
			expectView(text(/not an audit or a certification/)).toExist(),
			// Row 0 is the header.
			expectView(nth(all.role("row"), 1)).toContainText("CC6.1"),
			expectView(nth(all.role("row"), 1)).toContainText("Failing"),
			expectView(nth(all.role("row"), 1)).toContainText("and 2 more open findings"),
			expectView(nth(all.role("row"), 2)).toContainText("No evidence yet"),
			expectView(nth(all.role("row"), 3)).toContainText("Outside what Maple can see"),
			expectView(nth(all.role("row"), 4)).toContainText("S3.5 passed on 12 resources"),
			expectView(role("link", { name: "Hardware MFA should be enabled for the root user" })).toHaveAttr(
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
			),
			expectView(role("link", { name: "Missing org check on the invoice export route" })).toHaveAttr(
				"href",
				hrefOf(
					AppRoute.SecurityFinding({
						targetId: Schema.decodeSync(SecurityAuditTargetId)(
							"5ec0a0d1-0000-4000-8000-000000000001",
						),
						fingerprint: "authz-bypass",
					}),
				),
			),
			expectView(
				role("link", { name: "undici 6.19.2: Use of insufficiently random values" }),
			).toHaveAttr(
				"href",
				hrefOf(
					AppRoute.SecurityDependencies({
						search: { repo: "5ec0a0d1-0000-4000-8000-0000000000aa" },
					}),
				),
			),
			expectView(
				text("More evidence once you: Configure enterprise SSO; Add an alert destination."),
			).toExist(),
		)
	})

	test("each framework is a tab linking to its URL, and Compliance sits in the Security rail", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedSummary(NOW), populatedControlsPage(NOW))),
			expectView(role("link", { name: /ISO 27001/ })).toHaveAttr(
				"href",
				hrefOf(routeOf({ framework: "iso27001" })),
			),
			expectView(role("link", { name: "Compliance" })).toHaveAttr("href", hrefOf(routeOf())),
		)
	})

	test("with nothing connected the page says where evidence comes from", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(nothingConnectedSummary(NOW), nothingConnectedControls(NOW))),
			expectView(text("No sources connected yet")).toExist(),
			expectView(nth(all.role("row"), 1)).toContainText("No evidence yet"),
		)
	})

	test("a source that could not be read is named over the table", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedSummary(NOW), partialControlsPage(NOW))),
			expectView(text("Some sources couldn't be read")).toExist(),
			expectView(text(/Cloud accounts could not be read this time/)).toExist(),
		)
	})

	test("a control a failed read feeds shows Unknown and names the read, a failing one stays failing", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedSummary(NOW), partialControlsPage(NOW))),
			expectView(role("row", { name: /CC7\.2/ })).toContainText("Unknown"),
			expectView(role("row", { name: /CC7\.2/ })).toContainText("Not read this time: Cloud accounts"),
			expectView(role("row", { name: /CC6\.1/ })).toContainText("Failing"),
		)
	})

	test("coverage that only supports a control says so", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedSummary(NOW), populatedControlsPage(NOW))),
			expectView(role("row", { name: /CC7\.2/ })).toContainText(
				"GuardDuty is enabled (supporting, not enough alone)",
			),
		)
	})

	test("CIS AWS says why it has no evidence when only earlier CIS versions report", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedSummary(NOW), cisEarlierVersionsPage(NOW))),
			expectView(text("Why CIS AWS shows no evidence yet")).toExist(),
			expectView(text(/only CIS AWS v1\.2\.0 or v1\.4\.0/)).toExist(),
		)
	})

	test("other frameworks carry no CIS note", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedSummary(NOW), populatedControlsPage(NOW))),
			expectView(text("Why CIS AWS shows no evidence yet")).not.toExist(),
		)
	})

	test("Export CSV saves the shown framework once, and a failed export says so", () => {
		const model = loaded(populatedSummary(NOW), populatedControlsPage(NOW))
		const exporting = pageUpdate(model, Message.ClickedExport())
		expect(requests(exporting.commands ?? [])).toEqual(requests([ExportCsv({ framework: "soc2" })]))
		expect(pageUpdate(exporting.model, Message.ClickedExport()).commands ?? []).toEqual([])
		scene(
			{ update: pageUpdate, view },
			given(pageUpdate(exporting.model, Message.CompletedExport({ isSaved: false })).model),
			expectView(text("Export failed. Try again.")).toExist(),
		)
		expect(exportFileName("cis_aws", NOW)).toBe("maple-cis_aws-readiness-2026-12-01.csv")
	})

	test("an org outside the rollout is told so, not shown an error", () => {
		scene(
			{ update: pageUpdate, view },
			given(failedWith(toLoadFailure(new ComplianceDisabledError({ message: "Not enabled" })))),
			expectView(text("Compliance is not enabled for this organization")).toExist(),
			expectView(role("button", { name: "Retry" })).toBeAbsent(),
		)
	})

	test("a viewer without security access is told who can open it", () => {
		scene(
			{ update: pageUpdate, view },
			given(
				failedWith(
					toLoadFailure(new IntegrationsForbiddenError({ message: "Missing security:manage" })),
				),
			),
			expectView(text("Compliance is visible to org admins and engineers only")).toExist(),
		)
	})

	test("a failed read is an error that retries into the controls", () => {
		const failed = failedWith(
			toLoadFailure(new CompliancePersistenceError({ message: "Database unavailable" })),
		)
		const retried = pageUpdate(failed, Message.ClickedRetry()).model
		const summaryKey = retried.summary.key ?? ""
		const controlsKey = retried.controls.key ?? ""
		scene(
			{ update: pageUpdate, view },
			given(failed),
			expectView(text("Couldn't load compliance readiness")).toExist(),
			Mount.resolve(
				MountNetworkAutoRetry({ retryKey: JSON.stringify(Message.ClickedRetry()) }),
				Message.ClickedRetry(),
			),
			Command.resolve(
				FetchSummary({ key: summaryKey }),
				Message.CompletedFetchSummary({
					key: summaryKey,
					result: Result.succeed(populatedSummary(NOW)),
				}),
			),
			Command.resolve(
				FetchControls({ key: controlsKey, framework: "soc2" }),
				Message.CompletedFetchControls({
					key: controlsKey,
					result: Result.succeed(populatedControlsPage(NOW)),
				}),
			),
			Mount.expectEnded(MountNetworkAutoRetry),
			expectView(role("table", { name: "SOC 2 controls" })).toExist(),
		)
	})
})
