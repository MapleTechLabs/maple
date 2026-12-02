// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The connect flows that write from their own steps, as Stories on each card with `flow` props: what
// they send, what they hold and what they tell the page. Ported from `page/sources/new/*-flow.scene.test.ts`.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { ProviderCardEvents } from "../../integrations/detail/provider-card"
import { RetryStatuses } from "../../integrations/hub-messages"
import { PrometheusCardDef, prometheusCardImpl } from "../../integrations/providers/prometheus"
import { prometheusProps } from "../../integrations/providers/prometheus-fixtures"
import {
	PrometheusCardMessage as ScrapeMsg,
	ProbeScrapeTarget,
	SaveScrapeTarget,
} from "../../integrations/providers/prometheus-model"
import { TARGET_DOWN, TARGETS } from "../../integrations/providers/prometheus-states"
import type { FlowProps } from "./flow"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const flow = (stage: FlowProps["stage"] = "connect"): FlowProps => ({ stage, hasAddedTarget: false })

const scrapeStory = (integration: "prometheus" | "warpstream") =>
	Effect.map(
		Story.make(PrometheusCardDef.make(prometheusCardImpl), {
			...prometheusProps({ integration }),
			flow: flow(),
		}),
		(s) => {
			s.loaded("targets", TARGETS)
			return s
		},
	)

describe("Prometheus and WarpStream flow", () => {
	it("saving the endpoint probes it, without a Test button, and the new target counts as this visit's", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scrapeStory("warpstream")
					s.send(ScrapeMsg.ChangedField({ field: "url", value: TARGET_DOWN.url }))
					s.send(ScrapeMsg.SubmittedTargetForm()).expectExact(SaveScrapeTarget)
					expect(argsOf(s)).toEqual([
						expect.objectContaining({
							editingId: null,
							payload: expect.objectContaining({ url: TARGET_DOWN.url }),
						}),
					])
					s.resolve(SaveScrapeTarget, TARGET_DOWN.id).expectExact(
						ShowToast,
						RetryStatuses,
						ProbeScrapeTarget,
					)
					// The new target counts as this visit's: WarpStream's Connect is done once it probes.
					s.emitted(ProviderCardEvents.AddedTarget())
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.keepPending("checks")
					expect(s.model.selectedId).toBe(TARGET_DOWN.id)
					expect(s.model.probing).toEqual([TARGET_DOWN.id])
					s.resolve(ProbeScrapeTarget, { success: true, error: null })
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ShowToast, Component.noop)
					expect(s.model.probes[TARGET_DOWN.id]).toEqual({ success: true, error: null })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an edit saved from Choose data is a write, not a new target", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scrapeStory("prometheus")
					s.send(ScrapeMsg.ChangedField({ field: "url", value: TARGET_DOWN.url }))
					s.send(ScrapeMsg.SubmittedTargetForm()).expectExact(SaveScrapeTarget)
					s.resolve(SaveScrapeTarget, TARGET_DOWN.id)
					s.emitted(ProviderCardEvents.AddedTarget())
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.keepPending("checks")
					s.resolve(ProbeScrapeTarget, { success: true, error: null })
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.send(ScrapeMsg.ChangedField({ field: "name", value: "gateway" }))
					s.send(ScrapeMsg.SubmittedTargetForm()).expectExact(SaveScrapeTarget)
					expect(argsOf(s)[0]).toEqual(expect.objectContaining({ editingId: TARGET_DOWN.id }))
					// An edit is probed again and reads as a write to the page, not a new target.
					s.resolve(SaveScrapeTarget, TARGET_DOWN.id)
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ProbeScrapeTarget, { success: true, error: null })
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Probe again on a failed probe sends one probe for the saved target", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scrapeStory("prometheus")
					s.send(ScrapeMsg.ClickedProbe({ id: TARGET_DOWN.id })).expectExact(ProbeScrapeTarget)
					expect(argsOf(s)).toEqual([{ id: TARGET_DOWN.id }])
					s.keepPending(ProbeScrapeTarget)
					s.send(ScrapeMsg.ClickedProbe({ id: TARGET_DOWN.id }))
					expect(s.pending).toHaveLength(1)
					s.resolve(ProbeScrapeTarget, { success: false, error: "connection refused" })
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(ShowToast, Component.noop)
					expect(s.model.probes[TARGET_DOWN.id]).toEqual({
						success: false,
						error: "connection refused",
					})
				}),
			),
		).resolves.toBeUndefined()
	})
})
