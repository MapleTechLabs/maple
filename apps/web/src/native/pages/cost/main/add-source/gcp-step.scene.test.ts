// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { GcpCostConnector, GcpCostStatus } from "@maple/domain/http"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Effect, Schema } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { bqTableOf, gcpGrantCommands } from "../../shared/gcp-export"
import { button, link, run, text } from "../scene"
import { AddGcpCostSource, GcpStepNoDeps } from "./GcpStep"
import { StepEvents } from "./parts"

const CONNECTOR_A = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
const CONNECTOR_B = "028f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
const CONNECTOR_C = "038f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
const TABLE = "billing-proj.exports.gcp_billing_export_resource_v1_01ABCD_234567_89ABCD"
const READER_A = "maple-018f2b3c4d5e4f708192a3b4@acme-prod.iam.gserviceaccount.com"
const FIELD = Locator.attr("id", "cost-gcp-table")
const alert = HtmlLocator.role("alert")

type ConnectorWire = (typeof GcpCostStatus.Encoded)["connectors"][number]

const connector = (over: Partial<ConnectorWire> = {}): ConnectorWire => ({
	id: CONNECTOR_A,
	scopeType: "project",
	scopeId: "acme-prod",
	projectId: "acme-prod",
	metricsEnabled: true,
	readerEmail: READER_A,
	...over,
})

const status = (connectors: ReadonlyArray<ConnectorWire>) =>
	Schema.decodeSync(GcpCostStatus)({ connectors, exports: [] })

const step = () => HtmlScene.make(GcpStepNoDeps, { orgId: "org_acme", open: true, opening: 1 })

// The grant commands are drawn highlighted, once the highlighter loaded.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("grant commands", () => {
	it("name the reader account, the host project, and the typed table as bq writes it", () => {
		const commands = gcpGrantCommands(Schema.decodeSync(GcpCostConnector)(connector()), TABLE)
		expect(commands).toContain("gcloud services enable bigquery.googleapis.com --project=acme-prod")
		expect(commands).toContain(`--member=serviceAccount:${READER_A} \\\n  --role=roles/bigquery.jobUser`)
		expect(commands).toContain("billing-proj:exports.gcp_billing_export_resource_v1_01ABCD_234567_89ABCD")
		expect(bqTableOf("not a table")._tag).toBe("None")
	})
})

describe("the Google Cloud step", () => {
	it("reads the org's connections, takes a table id and adds it through the one connection", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.expect(text("Reading your Google Cloud connections")).toExist()
					s.loaded("status", status([connector()]))
					s.expect(text("Add Google Cloud")).toExist()
					s.expect(text("acme-prod")).toExist()
					s.expect(text("Billing export table")).toExist()
					// Nothing typed yet: nothing to add.
					s.expect(button("Add source")).toHaveAttribute("disabled")
					s.type(FIELD, TABLE)
					s.click(button("Add source")).expectExact(AddGcpCostSource)
					expect(s.pending[0]?.command.args).toEqual({ connectorId: CONNECTOR_A, tableRef: TABLE })
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(AddGcpCostSource, {
						_tag: "SucceededAdd",
						title: "Google Cloud added",
						description:
							"The first sync of billing account 01ABCD-234567-89ABCD runs within a few minutes.",
					})
					s.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "Google Cloud added",
							description:
								"The first sync of billing account 01ABCD-234567-89ABCD runs within a few minutes.",
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("adds through the connection picked, and never one without a reader account", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded(
						"status",
						status([
							connector({
								id: CONNECTOR_B,
								scopeId: "acme-staging",
								projectId: "acme-staging",
								metricsEnabled: false,
							}),
							connector(),
							connector({ id: CONNECTOR_C, scopeId: "acme-ops", projectId: "acme-ops" }),
						]),
					)
					s.expect(text("Turn on Metrics and resources for this connection first")).toExist()
					// One without a reader is not offered as a choice.
					s.expect(button(/^acme-staging/)).toBeAbsent()
					s.click(button(/^acme-ops/)).expectNone()
					s.type(FIELD, TABLE)
					s.click(button("Add source")).expectExact(AddGcpCostSource)
					expect(s.pending[0]?.command.args).toEqual({ connectorId: CONNECTOR_C, tableRef: TABLE })
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(AddGcpCostSource, {
						_tag: "FailedAdd",
						message: "That is not a Cloud Billing export table.",
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					s.keepPending("status")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org with no connection is sent to connect Google Cloud", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("status", status([]))
					s.expect(text("No Google Cloud project is connected yet")).toExist()
					s.expect(link("Connect Google Cloud")).toHaveAttribute(
						"href",
						"/sources/new?integration=gcp",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused add stays with the reason under the field until the id changes, and reads the connections again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("status", status([connector()]))
					s.type(FIELD, "acme.x.y")
					s.click(button("Add source")).expectExact(AddGcpCostSource)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(AddGcpCostSource, {
						_tag: "FailedAdd",
						message: "That is not a Cloud Billing export table.",
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					// One deleted or switched off since is no longer offered: the connections are read again.
					s.expect(text("Reading your Google Cloud connections")).toExist()
					s.loaded("status", status([connector()]))
					s.expect(alert).toHaveText("That is not a Cloud Billing export table.")
					s.type(FIELD, TABLE)
					s.expect(alert).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
