// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The AWS card's Edit data and checks, as the Foldkit card's scene tests had them.
import { Component } from "@effect/ui"
import type { V2AwsConnection } from "@maple/domain/http/v2"
import { AWS_METRIC_NAMESPACES } from "@maple/primitives"
import { AwsMetricStream } from "@maple/domain/aws"
import { Array as Arr, Effect, Schema } from "effect"
import { ProviderCardEvents } from "../detail/provider-card"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { FAILURE } from "../detail/piece-states"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { AwsCardMessage as Msg } from "./aws"
import { CheckAwsConnection, RereadAwsSetup, UpdateAwsMetricStream } from "./aws-model"
import { argsOf, run, story } from "./aws-scene"
import { awsStatus, METRICS_OFF, PENDING, RECEIVING, WAITING } from "./aws-states"

const ok = <A>(value: A) => ({ ok: value })
const decodeStream = Schema.decodeSync(AwsMetricStream)
const verified = (connection: V2AwsConnection): V2AwsConnection => ({
	...connection,
	verified_at: "2026-11-08T12:00:00.000Z",
})

describe("AWS card: Edit data", () => {
	it("streams the picked regions once, then opens the setup to deploy again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([METRICS_OFF])) })
					const id = METRICS_OFF.id
					s.send(Msg.ClickedMetrics({ id }))
					s.send(Msg.ToggledRegion({ id, region: "eu-central-1" }))
					s.send(Msg.ToggledRegion({ id, region: "us-east-1" }))
					s.send(Msg.ToggledNamespace({ id, namespace: "AWS/SQS" }))
					s.send(Msg.SubmittedMetrics({ id })).expectExact(UpdateAwsMetricStream)
					expect(argsOf(s)).toEqual([
						{
							id,
							metricStream: {
								regions: ["eu-central-1"],
								namespaces: Arr.filter(
									AWS_METRIC_NAMESPACES,
									(namespace) => namespace !== "AWS/SQS",
								),
							},
						},
					])
					s.keepPending(UpdateAwsMetricStream)
					// A second submit while saving sends nothing.
					s.send(Msg.SubmittedMetrics({ id }))
					expect(s.pending).toHaveLength(1)
					s.resolve(UpdateAwsMetricStream, {
						...METRICS_OFF,
						metric_stream: decodeStream({ regions: ["eu-central-1"], namespaces: ["AWS/ECS"] }),
					})
					expect(s.model.metrics).toMatchObject({
						_tag: "Editing",
						isPanelOpen: false,
						selection: { regions: ["eu-central-1"] },
					})
					expect(s.model.setupId).toBe(id)
					s.keepPending("setup")
					expect(argsOf(s)).toEqual([
						{},
						{ names: ["aws"] },
						{
							type: "success",
							title: "Metric stream added",
							description: "Run the setup again in AWS to start streaming.",
						},
					])
					s.resolve(RereadAwsSetup, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("without a region nothing is sent, and the picker says what is missing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([METRICS_OFF])) })
					const id = METRICS_OFF.id
					s.send(Msg.ToggledRegion({ id, region: "us-east-1" }))
					s.send(Msg.SubmittedMetrics({ id }))
					expect(s.pending).toHaveLength(0)
					expect(s.model.metrics).toMatchObject({
						error: "Pick at least one region and one service.",
					})
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused stream keeps the form open with the reason", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([METRICS_OFF])) })
					const id = METRICS_OFF.id
					s.send(Msg.ClickedMetrics({ id }))
					s.send(Msg.SubmittedMetrics({ id }))
					s.fail(UpdateAwsMetricStream, "Not allowed.")
					expect(s.model.metrics).toMatchObject({
						_tag: "Editing",
						isPanelOpen: true,
						error: "Not allowed.",
					})
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a save answered after the editor moved on only toasts, and leaves the other pick alone", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([METRICS_OFF, RECEIVING])) })
					s.send(Msg.ClickedMetrics({ id: METRICS_OFF.id }))
					s.send(Msg.SubmittedMetrics({ id: METRICS_OFF.id }))
					s.keepPending(UpdateAwsMetricStream)
					s.send(Msg.ClickedMetricsCancel())
					s.send(Msg.ClickedMetrics({ id: RECEIVING.id }))
					s.fail(UpdateAwsMetricStream, "Not allowed.").expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't turn on the metric stream",
							description: "Not allowed.",
						}),
					)
					expect(s.model.metrics).toMatchObject({
						_tag: "Editing",
						id: RECEIVING.id,
						isPanelOpen: true,
					})
					expect(s.model.setupId).toBeNull()
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("AWS card: checks", () => {
	it("while waiting, a tick checks quietly; the first success closes the setup with a toast", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([PENDING])) })
					s.send(Msg.ClickedSetup({ id: PENDING.id }))
					s.keepPending("setup")
					expect(s.model.setupWaiting).toBe(true)
					s.send(Msg.TickedPending()).expectExact(CheckAwsConnection)
					// A second tick while the check is out sends nothing.
					s.keepPending(CheckAwsConnection)
					s.send(Msg.TickedPending())
					expect(s.pending).toHaveLength(1)
					s.resolve(CheckAwsConnection, {
						connection: verified(PENDING),
						nowMs: INTEGRATIONS_NOW + 5000,
					})
					expect(s.model.setupId).toBeNull()
					expect(s.model.clockMs).toBe(INTEGRATIONS_NOW + 5000)
					expect(argsOf(s)).toEqual([
						{ names: ["aws"] },
						{
							type: "success",
							title: "AWS connected",
							description: "Maple can read account 123456789012.",
						},
					])
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a quiet check that fails says nothing; a click during it gets its result as a toast", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([PENDING])) })
					s.send(Msg.TickedPending())
					s.fail(CheckAwsConnection, { failure: FAILURE, nowMs: INTEGRATIONS_NOW })
					expect(s.pending).toHaveLength(0)
					s.send(Msg.TickedPending())
					s.keepPending(CheckAwsConnection)
					s.send(Msg.ClickedCheck({ id: PENDING.id }))
					expect(s.pending).toHaveLength(1)
					s.fail(CheckAwsConnection, { failure: FAILURE, nowMs: INTEGRATIONS_NOW }).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't check the AWS connection",
							description: FAILURE.message,
						}),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a background check verifying another connection leaves the open setup alone", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const other = { ...PENDING, id: WAITING.id, account_id: WAITING.account_id }
					const s = yield* story({ status: ok(awsStatus([PENDING, other])) })
					s.send(Msg.ClickedSetup({ id: PENDING.id }))
					s.keepPending("setup")
					s.send(Msg.TickedPending())
					expect(s.pending).toHaveLength(2)
					// The open setup's own check finds the stack still missing; the other one's verifies it.
					s.resolve(CheckAwsConnection, { connection: PENDING, nowMs: INTEGRATIONS_NOW })
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(CheckAwsConnection, { connection: verified(other), nowMs: INTEGRATIONS_NOW })
					expect(s.model.setupId).toBe(PENDING.id)
					expect(argsOf(s)).toEqual([{ names: ["aws"] }])
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a status read that finds the open setup verified closes it; Reconnect on a verified one stays open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([PENDING])) })
					s.send(Msg.ClickedSetup({ id: PENDING.id }))
					s.keepPending("setup")
					expect(s.subscriptions).toContain("aws-pending:true")
					expect(s.subscriptions).toContain("aws-setup-verified:null")
					s.loaded("status", awsStatus([verified(PENDING)]))
					// The verified setup asks to close itself; the waiting checks stop.
					const verifiedKey = `aws-setup-verified:${JSON.stringify(PENDING.id)}`
					expect(s.subscriptions).toContain(verifiedKey)
					expect(s.subscriptions).toContain("aws-pending:false")
					s.subscription(verifiedKey, Msg.SetupVerified({ id: PENDING.id }))
					expect(s.model.setupId).toBeNull()
					expect(argsOf(s)).toEqual([
						{
							type: "success",
							title: "AWS connected",
							description: "Maple can read account 123456789012.",
						},
					])
					s.resolve(ShowToast, Component.noop)
					s.send(Msg.ClickedSetup({ id: PENDING.id }))
					s.keepPending("setup")
					expect(s.model.setupWaiting).toBe(false)
					expect(s.model.setupId).toBe(PENDING.id)
					expect(s.subscriptions).toContain("aws-setup-verified:null")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Sync now on a working connection says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([RECEIVING])) })
					s.send(Msg.ClickedCheck({ id: RECEIVING.id }))
					s.resolve(CheckAwsConnection, { connection: RECEIVING, nowMs: INTEGRATIONS_NOW })
					expect(argsOf(s)).toEqual([
						{ names: ["aws"] },
						{ type: "success", title: "Connection works", description: "" },
					])
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
