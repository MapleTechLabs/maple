import * as Dialog from "@maple/views/ui/dialog"
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { Timestamp, type V2AwsConnection, type V2AwsIntegration } from "@maple/domain/http/v2"
import { AwsAccountId, AwsConnectionId } from "@maple/primitives"
import { AwsMetricStream } from "@maple/domain/aws"
import { AWS_METRIC_NAMESPACES } from "@maple/primitives"
import { Result, Schema, Array as Arr } from "effect"
import { AsyncData } from "foldkit"
import { click, Command, expect as expectView, given, role, scene, text, withViewInputs } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import * as Field from "@maple/views/ui/field"
import { PageOutMessage, type PageContext } from "../../../contract"
import {
	AwsMessage,
	isMetricsPanelOpen,
	isSavingMetricsOf,
	LoadAwsSetup,
	metricsErrorOf,
	moduleErrorOf,
	UpdateAwsModules,
} from "./aws"
import { Message } from "../../../integrations/message"
import type { Model } from "../../../integrations/model"
import { init, update } from "../../../integrations/update"
import { statusKey } from "../../../integrations/update-status"
import { overviewOf } from "../../../integrations/derive"
import { view as pageView } from "../../../integrations/view"

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const awsMsg = (message: AwsMessage) => Message.GotAwsMessage({ message })
const view = withViewInputs(pageView, { context })()
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

const connectionId = Schema.decodeSync(AwsConnectionId)("018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")

const connection = (overrides: Partial<V2AwsConnection> = {}): V2AwsConnection => ({
	id: connectionId,
	object: "aws_connection",
	account_id: Schema.decodeSync(AwsAccountId)("123456789012"),
	role_arn: "arn:aws:iam::123456789012:role/MapleIntegration-018f2b3c4d5e4f708192a3b4",
	oidc_issuer: "https://api.maple.dev/oidc/aws",
	oidc_subject: "aws-connection:018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8",
	modules: [],
	granted_modules: null,
	template_version: null,
	setup_outdated: false,
	verified_at: null,
	last_checked_at: null,
	last_check_error: null,
	metric_stream: null,
	metric_stream_changed_at: null,
	metrics_last_received_at: null,
	metrics_last_error: null,
	created_at: Schema.decodeSync(Timestamp)("2026-10-21T12:00:00.000Z"),
	...overrides,
})

const stream = Schema.decodeSync(AwsMetricStream)({ regions: ["us-east-1"], namespaces: ["AWS/ECS"] })

const entered = (): Model => init({ search: { integration: "aws" } }, context).model

const withStatus = (model: Model, connections: ReadonlyArray<V2AwsConnection>): Model => {
	const status: V2AwsIntegration = { object: "aws_integration", available: true, modules: [], connections }
	return pageUpdate(
		model,
		Message.CompletedLoadAws({ key: statusKey(context, "aws"), result: Result.succeed(status) }),
	).model
}

const COST_MODULE = {
	module: "cost",
	title: "Cost",
	summary: "Daily spend by service, read from Cost Explorer. AWS bills each request USD 0.01.",
	available: true,
} as const

/** The status of an org the Cost module is offered to. */
const withCost = (model: Model, connections: ReadonlyArray<V2AwsConnection>): Model => {
	const status: V2AwsIntegration = {
		object: "aws_integration",
		available: true,
		modules: [COST_MODULE],
		connections,
	}
	return pageUpdate(
		model,
		Message.CompletedLoadAws({ key: statusKey(context, "aws"), result: Result.succeed(status) }),
	).model
}

const typed = (value: string): Model =>
	pageUpdate(
		entered(),
		awsMsg(AwsMessage.GotAwsAccountIdMessage({ message: Field.Message.ChangedValue({ value }) })),
	).model

describe("aws card", () => {
	test("an account ID pasted with dashes is sent once; one too short never is", () => {
		const short = pageUpdate(typed("12345678901"), awsMsg(AwsMessage.SubmittedAwsAccount()))
		expect(names(short.commands)).toEqual([])
		expect(short.model.awsCard.createError).toBe("An AWS account ID is 12 digits.")

		const sent = pageUpdate(typed(" 1234-5678-9012 "), awsMsg(AwsMessage.SubmittedAwsAccount()))
		expect(names(sent.commands)).toEqual(["CreateAwsConnection"])
		expect(names(pageUpdate(sent.model, awsMsg(AwsMessage.SubmittedAwsAccount())).commands)).toEqual([])
	})

	test("a new connection asks for the role only: the stream is picked once Maple sees the account", () => {
		const sent = pageUpdate(typed("123456789012"), awsMsg(AwsMessage.SubmittedAwsAccount()))
		const [create] = sent.commands ?? []
		expect(create?.name).toBe("CreateAwsConnection")
		expect(create?.args).toEqual({ request: { account_id: "123456789012" } })
	})

	test("Edit data streams the picked regions, then the setup opens to redeploy", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z")
		const model = withStatus(entered(), [connection({ verified_at })])
		expect(overviewOf(model.statuses, model.nowMs, "aws")).toMatchObject({ issue: "Metrics off" })
		// The stream is the first thing the card lists as collected, with its Edit data action.
		scene(
			{ update: pageUpdate, view },
			given(model),
			expectView(text("Infrastructure metrics")).toExist(),
			expectView(text("Off")).toExist(),
			click(role("button", { name: "Edit data" })),
			expectView(role("button", { name: "Edit data", expanded: true })).toExist(),
		)

		const opened = pageUpdate(model, awsMsg(AwsMessage.ClickedAwsMetrics({ id: connectionId }))).model
		const edited = Arr.reduce(
			[
				awsMsg(AwsMessage.ToggledAwsRegion({ id: connectionId, region: "eu-central-1" })),
				awsMsg(AwsMessage.ToggledAwsRegion({ id: connectionId, region: "us-east-1" })),
				awsMsg(AwsMessage.ToggledAwsNamespace({ id: connectionId, namespace: "AWS/SQS" })),
			],
			opened,
			(next, message) => pageUpdate(next, message).model,
		)
		const sent = pageUpdate(edited, awsMsg(AwsMessage.SubmittedAwsMetrics({ id: connectionId })))
		const [update] = sent.commands ?? []
		expect(update?.name).toBe("UpdateAwsMetricStream")
		expect(update?.args).toEqual({
			id: connectionId,
			metricStream: {
				regions: ["eu-central-1"],
				namespaces: Arr.filter(AWS_METRIC_NAMESPACES, (namespace) => namespace !== "AWS/SQS"),
			},
		})
		// A second submit while saving sends nothing.
		expect(
			names(
				pageUpdate(sent.model, awsMsg(AwsMessage.SubmittedAwsMetrics({ id: connectionId }))).commands,
			),
		).toEqual([])

		const saved = pageUpdate(
			sent.model,
			awsMsg(
				AwsMessage.CompletedAwsMetricStream({
					id: connectionId,
					connection: connection({ verified_at, metric_stream: stream }),
					error: null,
				}),
			),
		)
		expect(isMetricsPanelOpen(saved.model.awsCard.metrics, connectionId)).toBe(false)
		expect(saved.model.awsCard.metrics).toMatchObject({ selection: { regions: ["eu-central-1"] } })
		expect(saved.model.awsCard.setupId).toBe(connectionId)
		expect(names(saved.commands)).toContain("LoadAwsSetup")
		expect(names(saved.commands)).toContain("LoadIntegrationsAwsStatus")
	})

	test("without a region nothing is sent, and the picker says what is missing", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z")
		const none = pageUpdate(
			withStatus(entered(), [connection({ verified_at })]),
			awsMsg(AwsMessage.ToggledAwsRegion({ id: connectionId, region: "us-east-1" })),
		).model
		const sent = pageUpdate(none, awsMsg(AwsMessage.SubmittedAwsMetrics({ id: connectionId })))
		expect(names(sent.commands)).toEqual([])
		expect(metricsErrorOf(sent.model.awsCard.metrics, connectionId)).toBe(
			"Pick at least one region and one service.",
		)
	})

	test("a stream saved while the setup is open reads the script again", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z")
		const model = withStatus(entered(), [connection({ verified_at })])
		const open = pageUpdate(model, awsMsg(AwsMessage.ClickedAwsSetup({ id: connectionId }))).model
		const loaded = pageUpdate(
			open,
			awsMsg(
				AwsMessage.CompletedLoadAwsSetup({
					key: open.awsCard.setup.key ?? "",
					result: Result.succeed({
						object: "aws_connection.setup",
						stack_name: "maple-integration",
						stack_region: "us-east-1",
						setup_script: "no stream",
						cleanup_script: "",
						cloudformation_template: "{}",
						terraform: "",
						metrics_stack_name: null,
						metrics_cloudformation_template: null,
					}),
				}),
			),
		).model
		const saving = pageUpdate(loaded, awsMsg(AwsMessage.SubmittedAwsMetrics({ id: connectionId }))).model
		const saved = pageUpdate(
			saving,
			awsMsg(
				AwsMessage.CompletedAwsMetricStream({
					id: connectionId,
					connection: connection({ verified_at, metric_stream: stream }),
					error: null,
				}),
			),
		)
		expect(names(saved.commands)).toContain("LoadAwsSetup")
	})

	test("a refused metric stream keeps the form open with the reason", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z")
		const opened = pageUpdate(
			withStatus(entered(), [connection({ verified_at })]),
			awsMsg(AwsMessage.ClickedAwsMetrics({ id: connectionId })),
		).model
		const sent = pageUpdate(opened, awsMsg(AwsMessage.SubmittedAwsMetrics({ id: connectionId }))).model
		const failed = pageUpdate(
			sent,
			awsMsg(
				AwsMessage.CompletedAwsMetricStream({
					id: connectionId,
					connection: null,
					error: "Not allowed.",
				}),
			),
		).model
		expect(isMetricsPanelOpen(failed.awsCard.metrics, connectionId)).toBe(true)
		expect(metricsErrorOf(failed.awsCard.metrics, connectionId)).toBe("Not allowed.")
		expect(isSavingMetricsOf(failed.awsCard.metrics, connectionId)).toBe(false)
	})

	describe("a save answered after the editor moved to another connection", () => {
		const otherId = Schema.decodeSync(AwsConnectionId)("018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f9")
		const moved = () => {
			const verified_at = Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z")
			const model = withStatus(entered(), [
				connection({ verified_at }),
				connection({ id: otherId, verified_at }),
			])
			const opened = pageUpdate(model, awsMsg(AwsMessage.ClickedAwsMetrics({ id: connectionId }))).model
			const sent = pageUpdate(
				opened,
				awsMsg(AwsMessage.SubmittedAwsMetrics({ id: connectionId })),
			).model
			const other = pageUpdate(sent, awsMsg(AwsMessage.ClickedAwsMetrics({ id: otherId }))).model
			return pageUpdate(
				other,
				awsMsg(AwsMessage.ToggledAwsRegion({ id: otherId, region: "eu-central-1" })),
			).model
		}

		test("its failure is a toast, and the other connection's pick stays as it was", () => {
			const failed = pageUpdate(
				moved(),
				awsMsg(
					AwsMessage.CompletedAwsMetricStream({
						id: connectionId,
						connection: null,
						error: "Not allowed.",
					}),
				),
			)
			expect(failed.outMessage).toMatchObject({ _tag: "RequestedToast", type: "error" })
			expect(metricsErrorOf(failed.model.awsCard.metrics, otherId)).toBeNull()
			expect(isMetricsPanelOpen(failed.model.awsCard.metrics, otherId)).toBe(true)
		})

		test("its success keeps the other panel open and does not open the first one's setup", () => {
			const saved = pageUpdate(
				moved(),
				awsMsg(
					AwsMessage.CompletedAwsMetricStream({
						id: connectionId,
						connection: connection({ metric_stream: stream }),
						error: null,
					}),
				),
			)
			expect(isMetricsPanelOpen(saved.model.awsCard.metrics, otherId)).toBe(true)
			expect(saved.model.awsCard.setupId).toBeNull()
			expect(names(saved.commands)).toContain("LoadIntegrationsAwsStatus")
		})
	})

	test("a new connection opens its setup and re-reads the status", () => {
		const sent = pageUpdate(typed("123456789012"), awsMsg(AwsMessage.SubmittedAwsAccount())).model
		const created = pageUpdate(sent, awsMsg(AwsMessage.SucceededAwsCreate({ connection: connection() })))
		expect(created.model.awsCard.setupId).toBe(connectionId)
		expect(created.model.awsCard.accountId.value).toBe("")
		expect(names(created.commands)).toContain("LoadAwsSetup")
		expect(names(created.commands)).toContain("LoadIntegrationsAwsStatus")
	})

	test("while waiting, a tick checks quietly; the first success closes the setup with a toast", () => {
		const waiting = pageUpdate(
			withStatus(entered(), [connection()]),
			awsMsg(AwsMessage.ClickedAwsSetup({ id: connectionId })),
		).model
		const ticked = pageUpdate(waiting, awsMsg(AwsMessage.TickedAwsPending()))
		expect(names(ticked.commands)).toEqual(["CheckAwsConnection"])
		// A check in flight is not sent twice.
		expect(names(pageUpdate(ticked.model, awsMsg(AwsMessage.TickedAwsPending())).commands)).toEqual([])

		const stillWaiting = pageUpdate(
			ticked.model,
			awsMsg(
				AwsMessage.CompletedAwsCheck({
					id: connectionId,
					quiet: true,
					connection: connection(),
					failure: null,
				}),
			),
		)
		expect(stillWaiting.outMessage).toBeUndefined()
		expect(stillWaiting.model.awsCard.setupId).toBe(connectionId)

		const verified = connection({
			verified_at: Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z"),
			template_version: 1,
			granted_modules: [],
		})
		const done = pageUpdate(
			ticked.model,
			awsMsg(
				AwsMessage.CompletedAwsCheck({
					id: connectionId,
					quiet: true,
					connection: verified,
					failure: null,
				}),
			),
		)
		expect(done.model.awsCard.setupId).toBeNull()
		// The check is newer than the page clock: it is read again so "checked" is not in the future.
		expect(names(done.commands)).toContain("ReadIntegrationsClock")
		expect(done.outMessage).toEqual(
			PageOutMessage.RequestedToast({
				type: "success",
				title: "AWS connected",
				description: "Maple can read account 123456789012.",
			}),
		)
	})

	test("opening another connection's setup never shows the first one's script meanwhile", () => {
		const other = Schema.decodeSync(AwsConnectionId)("028f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")
		const model = withStatus(entered(), [connection(), connection({ id: other })])
		const first = pageUpdate(model, awsMsg(AwsMessage.ClickedAwsSetup({ id: connectionId })))
		const [load] = first.commands ?? []
		const loaded = pageUpdate(
			first.model,
			awsMsg(
				AwsMessage.CompletedLoadAwsSetup({
					key: first.model.awsCard.setup.key ?? "",
					result: Result.succeed({
						object: "aws_connection.setup",
						stack_name: "maple-integration-first",
						stack_region: "us-east-1",
						setup_script: "first",
						cleanup_script: "first",
						cloudformation_template: "{}",
						terraform: "",
						metrics_stack_name: null,
						metrics_cloudformation_template: null,
					}),
				}),
			),
		).model
		expect(load?.name).toBe("LoadAwsSetup")
		const switched = pageUpdate(loaded, awsMsg(AwsMessage.ClickedAwsSetup({ id: other }))).model
		expect(switched.awsCard.setupId).toBe(other)
		expect(AsyncData.getData(switched.awsCard.setup.data)._tag).toBe("None")
	})

	test("a click during a background check gets that check's result as a toast", () => {
		const waiting = pageUpdate(
			withStatus(entered(), [connection()]),
			awsMsg(AwsMessage.ClickedAwsSetup({ id: connectionId })),
		).model
		const polling = pageUpdate(waiting, awsMsg(AwsMessage.TickedAwsPending())).model
		const clicked = pageUpdate(polling, awsMsg(AwsMessage.ClickedAwsCheck({ id: connectionId })))
		// The check in flight answers for both: no second call to AWS.
		expect(names(clicked.commands)).toEqual([])
		const failing = connection({ last_check_error: "Maple cannot assume the role yet." })
		const done = pageUpdate(
			clicked.model,
			awsMsg(
				AwsMessage.CompletedAwsCheck({
					id: connectionId,
					quiet: true,
					connection: failing,
					failure: null,
				}),
			),
		)
		expect(done.outMessage).toEqual(
			PageOutMessage.RequestedToast({
				type: "error",
				title: "The check failed",
				description: "Maple cannot assume the role yet.",
			}),
		)
	})

	test("a background check verifying another connection leaves the open setup alone", () => {
		const other = Schema.decodeSync(AwsConnectionId)("028f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")
		const open = pageUpdate(
			withStatus(entered(), [connection(), connection({ id: other })]),
			awsMsg(AwsMessage.ClickedAwsSetup({ id: connectionId })),
		).model
		const polling = pageUpdate(open, awsMsg(AwsMessage.TickedAwsPending())).model
		const verified = connection({
			id: other,
			verified_at: Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z"),
		})
		const done = pageUpdate(
			polling,
			awsMsg(
				AwsMessage.CompletedAwsCheck({ id: other, quiet: true, connection: verified, failure: null }),
			),
		)
		expect(done.model.awsCard.setupId).toBe(connectionId)
		expect(done.outMessage).toBeUndefined()
	})

	test("a connection waiting for its stack reads as setup in progress, not a failure", () => {
		const model = withStatus(entered(), [connection()])
		const overview = overviewOf(model.statuses, model.nowMs, "aws")
		expect(overview?.kind === "connected" && overview.health).toBe("pending")
		expect(overview?.kind === "connected" && overview.issue).toBe("Finish setup")
	})

	test("a verified connection whose stack is outdated needs attention, as its row says", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z")
		const model = withStatus(entered(), [connection({ verified_at, setup_outdated: true })])
		const overview = overviewOf(model.statuses, model.nowMs, "aws")
		expect(overview?.kind === "connected" && overview.health).toBe("attention")
		expect(overview?.kind === "connected" && overview.issue).toBe("Update the stack")
	})

	test("a verified stream is only fine while metrics arrive: the role check alone is not data", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-23T08:00:00.000Z")
		const at = (iso: string, connections: ReadonlyArray<V2AwsConnection>) =>
			pageUpdate(
				withStatus(entered(), connections),
				Message.CompletedReadClock({ nowMs: Date.parse(iso) }),
			).model
		const overview = (model: Model) => overviewOf(model.statuses, model.nowMs, "aws")
		const streaming = connection({ verified_at, metric_stream: stream })

		// Minutes after the deploy the first delivery is on its way.
		const fresh = at("2026-10-23T08:10:00.000Z", [streaming])
		expect(overview(fresh)).toMatchObject({ health: "pending", issue: "Waiting for metrics" })
		// An hour later with nothing delivered, it is not working, whatever the role check says.
		const silent = at("2026-10-23T09:00:00.000Z", [streaming])
		expect(overview(silent)).toMatchObject({ health: "attention", issue: "No metrics arriving" })

		const delivering = connection({
			verified_at,
			metric_stream: stream,
			metrics_last_received_at: Schema.decodeSync(Timestamp)("2026-10-23T08:59:00.000Z"),
		})
		expect(overview(at("2026-10-23T09:00:00.000Z", [delivering]))).toMatchObject({
			health: "healthy",
			issue: null,
		})
		expect(overview(at("2026-10-23T10:00:00.000Z", [delivering]))).toMatchObject({
			health: "attention",
			issue: "Metrics stopped",
		})
	})

	test("the card says why nothing arrives, step by step", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-23T08:00:00.000Z")
		const model = pageUpdate(
			withStatus(entered(), [connection({ verified_at, metric_stream: stream })]),
			Message.CompletedReadClock({ nowMs: Date.parse("2026-10-23T09:00:00.000Z") }),
		).model
		scene(
			{ update: pageUpdate, view },
			given(model),
			expectView(text("No metrics arriving")).toExist(),
			expectView(
				text("Maple assumes MapleIntegration-018f2b3c4d5e4f708192a3b4", { exact: false }),
			).toExist(),
			expectView(text("Nothing has arrived since the stream was set up", { exact: false })).toExist(),
		)
	})

	test("deliveries are one step: the first until something arrived, the latest after", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-23T08:00:00.000Z")
		const at = (connections: ReadonlyArray<V2AwsConnection>) =>
			pageUpdate(
				withStatus(entered(), connections),
				Message.CompletedReadClock({ nowMs: Date.parse("2026-10-23T09:00:00.000Z") }),
			).model
		scene(
			{ update: pageUpdate, view },
			given(at([connection({ verified_at, metric_stream: stream })])),
			expectView(text("First delivery", { exact: false })).toExist(),
			expectView(text("Latest delivery", { exact: false })).not.toExist(),
		)
		scene(
			{ update: pageUpdate, view },
			given(
				at([
					connection({
						verified_at,
						metric_stream: stream,
						metrics_last_received_at: Schema.decodeSync(Timestamp)("2026-10-23T08:59:00.000Z"),
					}),
				]),
			),
			expectView(text("Latest delivery", { exact: false })).toExist(),
			expectView(text("First delivery", { exact: false })).not.toExist(),
		)
	})

	test("a connection whose stack was never deployed leads with Finish setup; a verified one offers Reconnect", () => {
		scene(
			{ update: pageUpdate, view },
			given(withStatus(entered(), [connection()])),
			expectView(role("button", { name: "Finish setup" })).toExist(),
			expectView(role("button", { name: "Reconnect" })).not.toExist(),
			// Nothing to edit before Maple sees the account.
			expectView(role("button", { name: "Edit data" })).not.toExist(),
		)
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-23T08:00:00.000Z")
		scene(
			{ update: pageUpdate, view },
			given(withStatus(entered(), [connection({ verified_at })])),
			expectView(role("button", { name: "Reconnect" })).toExist(),
			expectView(role("button", { name: "Finish setup" })).not.toExist(),
		)
	})

	test("a streaming connection's ingest is read with its status and shown by namespace and region", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-23T08:00:00.000Z")
		const delivering = connection({
			verified_at,
			metric_stream: Schema.decodeSync(AwsMetricStream)({
				regions: ["us-east-1", "eu-central-1"],
				namespaces: ["AWS/ECS"],
			}),
			metrics_last_received_at: Schema.decodeSync(Timestamp)("2026-10-23T08:59:00.000Z"),
		})
		const status: V2AwsIntegration = {
			object: "aws_integration",
			available: true,
			modules: [],
			// One without a stream sends nothing to read.
			connections: [
				delivering,
				connection({
					id: Schema.decodeSync(AwsConnectionId)("028f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"),
				}),
			],
		}
		const arrived = pageUpdate(
			pageUpdate(
				entered(),
				Message.CompletedReadClock({ nowMs: Date.parse("2026-10-23T09:00:00.000Z") }),
			).model,
			Message.CompletedLoadAws({ key: statusKey(context, "aws"), result: Result.succeed(status) }),
		)
		// Pages that do not show the AWS card never ask the warehouse.
		const elsewhere = pageUpdate(
			init({ search: {} }, context).model,
			Message.CompletedLoadAws({ key: statusKey(context, "aws"), result: Result.succeed(status) }),
		)
		expect(names(elsewhere.commands)).not.toContain("LoadAwsIngest")
		const loads = Arr.filter(arrived.commands ?? [], (command) => command.name === "LoadAwsIngest")
		expect(Arr.map(loads, (command) => command.args)).toEqual([
			{ key: expect.any(String), id: connectionId },
		])
		const key = arrived.model.awsCard.ingest[connectionId]?.key ?? ""
		const loaded = pageUpdate(
			arrived.model,
			awsMsg(
				AwsMessage.CompletedLoadAwsIngest({
					id: connectionId,
					key,
					result: Result.succeed({
						object: "aws_connection.ingest",
						window_start: Schema.decodeSync(Timestamp)("2026-10-23T08:00:00.000Z"),
						window_end: Schema.decodeSync(Timestamp)("2026-10-23T09:00:00.000Z"),
						data_points: 3600,
						last_point_at: Schema.decodeSync(Timestamp)("2026-10-23T08:59:00.000Z"),
						groups: [
							{
								namespace: "AWS/ECS",
								region: "us-east-1",
								metrics: 12,
								data_points: 3600,
								resources: 9,
								sample_resources: ["api", "checkout"],
								last_point_at: Schema.decodeSync(Timestamp)("2026-10-23T08:59:00.000Z"),
							},
						],
					}),
				}),
			),
		).model
		scene(
			{ update: pageUpdate, view },
			given(loaded),
			expectView(text("Receiving metrics")).toExist(),
			expectView(text("AWS/ECS")).toExist(),
			expectView(text("in the last hour", { exact: false })).toExist(),
			// A configured region that sent nothing is named, the one that did is not.
			expectView(text("Nothing from eu-central-1 in the last hour", { exact: false })).toExist(),
			expectView(text("Nothing from us-east-1 in the last hour", { exact: false })).not.toExist(),
		)
	})

	test("a status read that finds the open setup verified closes it", () => {
		const waiting = pageUpdate(
			withStatus(entered(), [connection()]),
			awsMsg(AwsMessage.ClickedAwsSetup({ id: connectionId })),
		).model
		const verified = connection({ verified_at: Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z") })
		const status: V2AwsIntegration = {
			object: "aws_integration",
			available: true,
			modules: [],
			connections: [verified],
		}
		const arrived = pageUpdate(
			waiting,
			Message.CompletedLoadAws({ key: statusKey(context, "aws"), result: Result.succeed(status) }),
		)
		expect(arrived.model.awsCard.setupId).toBeNull()
		expect(arrived.outMessage?._tag).toBe("RequestedToast")
	})

	test("a disconnect keeps the stack's cleanup script until it is dismissed", () => {
		const confirming = pageUpdate(
			withStatus(entered(), [connection()]),
			awsMsg(AwsMessage.ClickedAwsDisconnect({ id: connectionId })),
		).model
		const sent = pageUpdate(confirming, awsMsg(AwsMessage.ConfirmedAwsDisconnect()))
		expect(names(sent.commands)).toEqual(["DeleteAwsConnection"])
		const removed = {
			connectionId,
			accountId: "123456789012",
			cleanupScript: "aws cloudformation delete-stack",
		}
		const done = pageUpdate(
			sent.model,
			awsMsg(AwsMessage.CompletedAwsDisconnect({ id: connectionId, removed, error: null })),
		)
		expect(done.model.awsCard.removed).toEqual([removed])
		// The role outlives the connection, so the script outlives the page.
		expect(names(done.commands)).toContain("WriteAwsRemovedStacks")
		expect(names(done.commands)).toContain("LoadIntegrationsAwsStatus")

		const dismissed = pageUpdate(done.model, awsMsg(AwsMessage.DismissedAwsRemoved({ connectionId })))
		expect(dismissed.model.awsCard.removed).toEqual([])
		expect(names(dismissed.commands)).toEqual(["WriteAwsRemovedStacks"])
	})

	test("while a disconnect is out its dialog stays open on its account, and its answer closes it", () => {
		const other = Schema.decodeSync(AwsConnectionId)("028f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")
		const confirming = pageUpdate(
			withStatus(entered(), [connection(), connection({ id: other })]),
			awsMsg(AwsMessage.ClickedAwsDisconnect({ id: connectionId })),
		).model
		const sent = pageUpdate(confirming, awsMsg(AwsMessage.ConfirmedAwsDisconnect())).model
		const escaped = pageUpdate(
			sent,
			awsMsg(AwsMessage.GotAwsDisconnectDialogMessage({ message: Dialog.Message.PressedEscape() })),
		).model
		expect(escaped.awsCard.disconnectDialog.isOpen).toBe(true)
		const reopened = pageUpdate(
			pageUpdate(escaped, awsMsg(AwsMessage.ClickedAwsSetup({ id: other }))).model,
			awsMsg(AwsMessage.ClickedAwsDisconnect({ id: other })),
		).model
		expect(reopened.awsCard.disconnect).toEqual({ _tag: "Disconnecting", id: connectionId })
		expect(names(pageUpdate(reopened, awsMsg(AwsMessage.ConfirmedAwsDisconnect())).commands)).toEqual([])
		const done = pageUpdate(
			reopened,
			awsMsg(
				AwsMessage.CompletedAwsDisconnect({
					id: connectionId,
					removed: {
						connectionId,
						accountId: "123456789012",
						cleanupScript: "aws cloudformation delete-stack",
					},
					error: null,
				}),
			),
		).model
		expect(done.awsCard.disconnect).toEqual({ _tag: "Confirming", id: connectionId })
		expect(done.awsCard.disconnectDialog.isOpen).toBe(false)
		expect(done.awsCard.setupId).toBe(other)
	})

	test("entering the card reads the stacks this browser kept for the org", () => {
		expect(names(init({ search: { integration: "aws" } }, context).commands)).toContain(
			"ReadAwsRemovedStacks",
		)
	})
	describe("the Security scan module", () => {
		const SECURITY_MODULE = {
			module: "security",
			title: "Security scan",
			summary: "GuardDuty, Security Hub, Inspector and Access Analyzer findings, and CloudTrail.",
			available: true,
		} as const
		const withSecurity = (connections: ReadonlyArray<V2AwsConnection>): Model =>
			pageUpdate(
				entered(),
				Message.CompletedLoadAws({
					key: statusKey(context, "aws"),
					result: Result.succeed({
						object: "aws_integration",
						available: true,
						modules: [COST_MODULE, SECURITY_MODULE],
						connections,
					} satisfies V2AwsIntegration),
				}),
			).model
		const verified = (overrides: Partial<V2AwsConnection> = {}) =>
			connection({
				verified_at: "2026-10-23T08:00:00.000Z",
				template_version: 2,
				granted_modules: [],
				...overrides,
			})
		const securitySwitch = role("switch", { name: "Security scan" })

		test("granted, it reads and links to the cloud findings", () => {
			scene(
				{ update: pageUpdate, view },
				given(withSecurity([verified({ modules: ["security"], granted_modules: ["security"] })])),
				expectView(securitySwitch).toBeChecked(),
				expectView(text("Needs a stack update")).not.toExist(),
				expectView(role("link", { name: "Open cloud findings" })).toExist(),
			)
		})

		test("asked for but not granted, it says the stack needs an update", () => {
			scene(
				{ update: pageUpdate, view },
				given(withSecurity([verified({ modules: ["security"] })])),
				expectView(securitySwitch).toBeChecked(),
				expectView(text("Needs a stack update")).toExist(),
			)
		})

		test("its switch asks for the module beside the others", () => {
			const model = withSecurity([verified({ modules: ["cost"], granted_modules: ["cost"] })])
			expect(
				pageUpdate(
					model,
					awsMsg(AwsMessage.ToggledAwsModule({ id: connectionId, module: "security" })),
				).commands,
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: UpdateAwsModules.name,
						args: { id: connectionId, modules: ["cost", "security"] },
					}),
				]),
			)
		})

		test("a refused change shows its reason under its own switch only", () => {
			const model = withSecurity([verified({ modules: ["cost"], granted_modules: ["cost"] })])
			const saving = pageUpdate(
				model,
				awsMsg(AwsMessage.ToggledAwsModule({ id: connectionId, module: "security" })),
			).model
			const refused = pageUpdate(
				saving,
				awsMsg(
					AwsMessage.CompletedAwsModules({
						id: connectionId,
						connection: null,
						error: "Not allowed here",
					}),
				),
			).model
			const save = refused.awsCard.moduleSave
			expect(moduleErrorOf(save, connectionId, "security")).toBe("Not allowed here")
			expect(moduleErrorOf(save, connectionId, "cost")).toBeNull()
		})
	})

	describe("the Cost module", () => {
		const verified_at = Schema.decodeSync(Timestamp)("2026-10-21T12:05:00.000Z")
		const verified = (overrides: Partial<V2AwsConnection> = {}) =>
			connection({ verified_at, template_version: 2, granted_modules: [], ...overrides })
		const costSwitch = role("switch", { name: "Cost" })

		test("an org the module is not offered to sees no Cost row", () => {
			const unavailable: V2AwsIntegration = {
				object: "aws_integration",
				available: true,
				modules: [{ ...COST_MODULE, available: false }],
				connections: [verified()],
			}
			const model = pageUpdate(
				entered(),
				Message.CompletedLoadAws({
					key: statusKey(context, "aws"),
					result: Result.succeed(unavailable),
				}),
			).model
			scene(
				{ update: pageUpdate, view },
				given(model),
				expectView(text("123456789012")).toExist(),
				expectView(costSwitch).not.toExist(),
				expectView(text(COST_MODULE.summary)).not.toExist(),
			)
			scene(
				{ update: pageUpdate, view },
				given(withStatus(entered(), [verified()])),
				expectView(costSwitch).not.toExist(),
			)
		})

		test("off says so beside the module's summary, and turning it on keeps the other modules", () => {
			const model = withCost(entered(), [
				verified({ modules: ["inventory"], granted_modules: ["inventory"] }),
			])
			scene(
				{ update: pageUpdate, view },
				given(model),
				expectView(costSwitch).not.toBeChecked(),
				expectView(text(COST_MODULE.summary)).toExist(),
				// Off carries no status: the switch says it.
				expectView(text("Reading")).not.toExist(),
				expectView(text("Needs a stack update")).not.toExist(),
			)
			const sent = pageUpdate(
				model,
				awsMsg(AwsMessage.ToggledAwsModule({ id: connectionId, module: "cost" })),
			)
			expect(Arr.map(sent.commands ?? [], ({ name, args }) => ({ name, args }))).toEqual([
				{ name: UpdateAwsModules.name, args: { id: connectionId, modules: ["inventory", "cost"] } },
			])
			// A second toggle while saving sends nothing.
			expect(
				names(
					pageUpdate(
						sent.model,
						awsMsg(AwsMessage.ToggledAwsModule({ id: connectionId, module: "cost" })),
					).commands,
				),
			).toEqual([])
		})

		test("once saved the switch is on, the status is read again and the setup opens to update the stack", () => {
			const model = withCost(entered(), [verified()])
			const sent = pageUpdate(
				model,
				awsMsg(AwsMessage.ToggledAwsModule({ id: connectionId, module: "cost" })),
			).model
			const saved = pageUpdate(
				sent,
				awsMsg(
					AwsMessage.CompletedAwsModules({
						id: connectionId,
						connection: verified({ modules: ["cost"], setup_outdated: true }),
						error: null,
					}),
				),
			)
			expect(names(saved.commands)).toContain("LoadIntegrationsAwsStatus")
			expect(names(saved.commands)).toContain("LoadAwsSetup")
			expect(saved.model.awsCard.setupId).toBe(connectionId)
			expect(saved.outMessage).toEqual(
				PageOutMessage.RequestedToast({
					type: "success",
					title: "Cost turned on",
					description: "Run the setup again in AWS to grant it.",
				}),
			)
			scene(
				{ update: pageUpdate, view },
				given(saved.model),
				expectView(costSwitch).toBeChecked(),
				expectView(costSwitch).toBeEnabled(),
				expectView(text("Needs a stack update")).toExist(),
				expectView(
					text("Update the stack to add read-only billing access", { exact: false }),
				).toExist(),
				expectView(text("Deploy the stack again")).toExist(),
			)
		})

		test("on but not granted offers the stack's script; granted links to the Cost page", () => {
			const waiting = withCost(entered(), [verified({ modules: ["cost"], setup_outdated: true })])
			scene(
				{ update: pageUpdate, view },
				given(waiting),
				expectView(costSwitch).toBeChecked(),
				expectView(text("Needs a stack update")).toExist(),
				expectView(
					text("Update the stack to add read-only billing access", { exact: false }),
				).toExist(),
				expectView(role("link", { name: "Open Cost" })).not.toExist(),
				expectView(text("Deploy the stack again")).not.toExist(),
				click(role("button", { name: "Update the stack" })),
				Command.resolve(
					LoadAwsSetup,
					AwsMessage.CompletedLoadAwsSetup({
						key:
							pageUpdate(waiting, awsMsg(AwsMessage.ClickedAwsSetup({ id: connectionId })))
								.model.awsCard.setup.key ?? "",
						result: Result.succeed({
							object: "aws_connection.setup",
							stack_name: "maple-integration-with-cost",
							stack_region: "us-east-1",
							setup_script: "aws cloudformation deploy",
							cleanup_script: "",
							cloudformation_template: "{}",
							terraform: "",
							metrics_stack_name: null,
							metrics_cloudformation_template: null,
						}),
					}),
				),
				// The same setup Reconnect opens: the stack's script, to run again.
				expectView(text("Deploy the stack again")).toExist(),
				expectView(
					text("It deploys the stack maple-integration-with-cost", { exact: false }),
				).toExist(),
			)
			const granted = withCost(entered(), [verified({ modules: ["cost"], granted_modules: ["cost"] })])
			scene(
				{ update: pageUpdate, view },
				given(granted),
				expectView(costSwitch).toBeChecked(),
				expectView(text("Needs a stack update")).not.toExist(),
				expectView(role("link", { name: "Open Cost" })).toHaveAttr("href", "/cost"),
				expectView(role("button", { name: "Update the stack" })).not.toExist(),
			)
		})

		test("a connection whose stack was never deployed waits for it, without a second script button", () => {
			scene(
				{ update: pageUpdate, view },
				given(withCost(entered(), [connection({ modules: ["cost"] })])),
				expectView(costSwitch).toBeChecked(),
				expectView(text("Waiting for the stack")).toExist(),
				expectView(text("once the stack is deployed", { exact: false })).toExist(),
				expectView(role("button", { name: "Update the stack" })).not.toExist(),
			)
		})

		test("turning it off sends the other modules without it", () => {
			const model = withCost(entered(), [
				verified({ modules: ["inventory", "cost"], granted_modules: ["inventory", "cost"] }),
			])
			const sent = pageUpdate(
				model,
				awsMsg(AwsMessage.ToggledAwsModule({ id: connectionId, module: "cost" })),
			)
			expect(Arr.map(sent.commands ?? [], ({ name, args }) => ({ name, args }))).toEqual([
				{ name: UpdateAwsModules.name, args: { id: connectionId, modules: ["inventory"] } },
			])
			const saved = pageUpdate(
				sent.model,
				awsMsg(
					AwsMessage.CompletedAwsModules({
						id: connectionId,
						connection: verified({
							modules: ["inventory"],
							granted_modules: ["inventory", "cost"],
							setup_outdated: true,
						}),
						error: null,
					}),
				),
			)
			expect(saved.outMessage).toMatchObject({ _tag: "RequestedToast", title: "Cost turned off" })
			scene(
				{ update: pageUpdate, view },
				given(saved.model),
				expectView(costSwitch).not.toBeChecked(),
				expectView(text("Reading")).not.toExist(),
			)
		})

		test("a refused change says why on the row and leaves the switch as it was", () => {
			const model = withCost(entered(), [verified()])
			scene(
				{ update: pageUpdate, view },
				given(model),
				click(costSwitch),
				Command.expectHas(UpdateAwsModules({ id: connectionId, modules: ["cost"] })),
				// While the change is saved the switch holds where it was.
				expectView(costSwitch).not.toBeChecked(),
				expectView(costSwitch).toBeDisabled(),
				Command.resolve(
					UpdateAwsModules,
					AwsMessage.CompletedAwsModules({
						id: connectionId,
						connection: null,
						error: "Cost is not available for this organization.",
					}),
				),
				expectView(costSwitch).not.toBeChecked(),
				expectView(costSwitch).toBeEnabled(),
				expectView(role("alert")).toHaveText("Cost is not available for this organization."),
				expectView(text("Deploy the stack again")).not.toExist(),
			)
		})

		test("a member reads the state and cannot change it", () => {
			const member: Model = { ...withCost(entered(), [verified()]), grants: [] }
			scene(
				{ update: pageUpdate, view },
				given(member),
				expectView(costSwitch).toBeDisabled(),
				expectView(
					role("group", { name: Policy.denialFor("integrations:manage").message }),
				).toExist(),
			)
			expect(
				names(
					pageUpdate(
						member,
						awsMsg(AwsMessage.ToggledAwsModule({ id: connectionId, module: "cost" })),
					).commands,
				),
			).toEqual([])
		})
	})
})
