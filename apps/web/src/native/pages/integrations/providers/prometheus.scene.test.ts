// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Prometheus card: selection and its refreshes, the edit form, probes, deletes, and grants.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import type * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { ProviderCardEvents } from "../detail/provider-card"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { FAILURE } from "../detail/piece-states"
import { RetryStatuses } from "../hub-messages"
import { PrometheusCardMessage as Msg } from "./prometheus"
import { prometheusProps, seededPrometheusCard } from "./prometheus-fixtures"
import {
	DeleteScrapeTarget,
	ProbeScrapeTarget,
	RefreshScrapeChecks,
	SaveScrapeTarget,
	ToggleScrapeTarget,
} from "./prometheus-model"
import { type PrometheusCase, TARGET_DOWN, TARGET_MANAGED, TARGET_UP, TARGETS } from "./prometheus-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const LIST: PrometheusCase = { status: { ok: TARGETS } }
/** One target, so its row's Sync now is the only one. */
const ONE: PrometheusCase = { status: { ok: [TARGET_UP] } }

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

const keysOf = (subscriptions: ReadonlyArray<string>, name: string) =>
	Arr.filter(subscriptions, Str.startsWith(`${name}:`))

const story = (c: PrometheusCase) =>
	Effect.gen(function* () {
		const s = yield* Story.make(seededPrometheusCard(c), prometheusProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("targets", c.status.ok)
		return s
	})

const given = (c: PrometheusCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededPrometheusCard(c), prometheusProps(c))
		if (c.status !== undefined && "ok" in c.status) s.loaded("targets", c.status.ok)
		return s
	})

describe("Prometheus card", () => {
	it("re-reads the list every 30 s, and a selected target's checks every 10 s", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIST)
					expect(keysOf(s.subscriptions, "scrape-checks-refresh")).toEqual([
						'scrape-checks-refresh:""',
					])
					s.send(Msg.TickedTargetsRefresh()).expectExact(
						RetryStatuses.make({ names: ["scrapeTargets"] }),
					)
					s.resolve(RetryStatuses, Component.noop)
					// Nothing selected: the checks tick asks for nothing.
					s.send(Msg.TickedChecksRefresh())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ClickedTarget({ id: TARGET_UP.id }))
					expect(s.model.selectedId).toBe(TARGET_UP.id)
					expect(keysOf(s.subscriptions, "scrape-checks-refresh")).toEqual([
						`scrape-checks-refresh:"${TARGET_UP.id}"`,
					])
					s.loaded("checks", [])
					s.send(Msg.TickedChecksRefresh()).expectExact(RefreshScrapeChecks)
					s.resolve(RefreshScrapeChecks, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Edit opens the form on the target; a save goes out once, then toasts, re-reads and probes", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIST)
					s.send(Msg.PickedTargetAction({ id: TARGET_DOWN.id, value: "edit" }))
					expect(s.model.isFormOpen).toBe(true)
					expect(s.model.form.name.value).toBe("api-gateway")
					expect(s.model.form.authType).toBe("bearer")
					s.send(Msg.ChangedField({ field: "url", value: " https://gw.example.com/metrics " }))
					s.send(Msg.SubmittedTargetForm()).expectExact(SaveScrapeTarget)
					expect(argsOf(s)).toEqual([
						{
							editingId: TARGET_DOWN.id,
							payload: {
								name: "api-gateway",
								scrape_interval_seconds: TARGET_DOWN.scrape_interval_seconds,
								service_name: "checkout-api",
								url: "https://gw.example.com/metrics",
								auth_type: "bearer",
								auth_credentials: undefined,
							},
						},
					])
					s.keepPending(SaveScrapeTarget)
					// A second submit, or Escape, while the save is out does nothing.
					s.send(Msg.SubmittedTargetForm())
					s.send(Msg.ClosedForm())
					expect(s.pending).toHaveLength(1)
					expect(s.model.isFormOpen).toBe(true)
					s.resolve(SaveScrapeTarget, TARGET_DOWN.id)
					expect(s.model.isFormOpen).toBe(false)
					expect(argsOf(s)).toEqual([
						{ type: "success", title: "Scrape target updated", description: "" },
						{ names: ["scrapeTargets"] },
						{ id: TARGET_DOWN.id },
					])
					expect(s.model.probing).toEqual([TARGET_DOWN.id])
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

	it("an out-of-range interval keeps the form invalid; a new auth type clears the credentials", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIST)
					s.send(Msg.ClickedEditTarget({ id: TARGET_UP.id }))
					s.send(Msg.ChangedField({ field: "interval", value: "2" }))
					s.send(Msg.SubmittedTargetForm())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.PickedAuthType({ value: "bearer" }))
					s.send(Msg.ChangedField({ field: "token", value: "secret" }))
					s.send(Msg.PickedAuthType({ value: "basic" }))
					expect(s.model.form.authType).toBe("basic")
					expect(s.model.form.token.value).toBe("")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a managed target cannot be edited or deleted", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIST)
					s.send(Msg.PickedTargetAction({ id: TARGET_MANAGED.id, value: "edit" }))
					s.send(Msg.PickedTargetAction({ id: TARGET_MANAGED.id, value: "delete" }))
					expect(s.model.isFormOpen).toBe(false)
					expect(s.model.isDeleteOpen).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed probe toasts and stops spinning", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ONE)
					s.send(Msg.ClickedProbe({ id: TARGET_UP.id })).expectExact(ProbeScrapeTarget)
					s.fail(ProbeScrapeTarget, FAILURE).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't test connection",
							description: FAILURE.message,
						}),
					)
					s.resolve(ShowToast, Component.noop)
					expect(s.model.probing).toEqual([])
					expect(s.model.probes[TARGET_UP.id]).toEqual({ success: false, error: FAILURE.message })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the enable switch writes the flipped value once, then re-reads the list", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(LIST)
					s.send(Msg.ClickedToggleTarget({ id: TARGET_MANAGED.id })).expectExact(ToggleScrapeTarget)
					expect(argsOf(s)).toEqual([{ id: TARGET_MANAGED.id, enabled: true }])
					s.keepPending(ToggleScrapeTarget)
					s.send(Msg.ClickedToggleTarget({ id: TARGET_MANAGED.id }))
					expect(s.pending).toHaveLength(1)
					s.resolve(ToggleScrapeTarget, Component.noop).expectExact(
						RetryStatuses.make({ names: ["scrapeTargets"] }),
					)
					expect(s.model.toggling).toEqual([])
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("delete confirms once; Escape waits for it; success closes, deselects and re-reads", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...LIST, selected: TARGET_DOWN.id })
					s.loaded("checks", [])
					s.send(Msg.PickedTargetAction({ id: TARGET_DOWN.id, value: "delete" }))
					expect(s.model.isDeleteOpen).toBe(true)
					s.send(Msg.ConfirmedTargetDelete()).expectExact(DeleteScrapeTarget)
					s.keepPending(DeleteScrapeTarget)
					s.send(Msg.ClosedDelete())
					s.send(Msg.ConfirmedTargetDelete())
					expect(s.model.isDeleteOpen).toBe(true)
					expect(s.pending).toHaveLength(1)
					s.resolve(DeleteScrapeTarget, Component.noop)
					expect(s.model.isDeleteOpen).toBe(false)
					expect(s.model.selectedId).toBe(null)
					expect(argsOf(s)).toEqual([
						{ type: "success", title: "Scrape target deleted", description: "" },
						{ names: ["scrapeTargets"] },
					])
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Prometheus card grants", () => {
	const as = (grants: ReadonlyArray<Policy.Permission>) => ({ ...ONE, grants })

	it("probing, pausing and editing follow scrape_targets:manage, not integrations:manage", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const view = yield* given(as(["telemetry:read", "integrations:manage"]))
					view.expect(button("Sync now")).toHaveAttribute("disabled")
					const s = yield* story(as(["telemetry:read", "integrations:manage"]))
					s.send(Msg.ClickedProbe({ id: TARGET_UP.id }))
					s.send(Msg.ClickedToggleTarget({ id: TARGET_UP.id }))
					s.send(Msg.ClickedEditTarget({ id: TARGET_UP.id }))
					s.send(Msg.PickedTargetAction({ id: TARGET_UP.id, value: "delete" }))
					expect(s.pending).toHaveLength(0)
					expect(s.model.isFormOpen).toBe(false)
					expect(s.model.isDeleteOpen).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("scrape_targets:manage alone unlocks them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(as(["telemetry:read", "scrape_targets:manage"]))
					s.expect(button("Sync now")).toHaveAttribute("disabled", false)
					s.click(button("Sync now")).expectExact(ProbeScrapeTarget)
					s.fail(ProbeScrapeTarget, FAILURE)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
