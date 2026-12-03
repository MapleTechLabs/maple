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
import { FAILURE } from "../../integrations/detail/piece-states"
import { PlanetscaleCardDef, planetscaleCardImpl } from "../../integrations/providers/planetscale"
import { planetscaleProps } from "../../integrations/providers/planetscale-fixtures"
import {
	PlanetscaleCardMessage as PsMsg,
	SelectPlanetscaleOrganization,
	SetPlanetscaleMetricsToken,
} from "../../integrations/providers/planetscale-model"
import {
	PS_DATABASES,
	PS_LIVE,
	PS_ORGANIZATIONS,
	PS_PENDING_ORG,
} from "../../integrations/providers/planetscale-states"
import { AwsCardDef, awsCardImpl } from "../../integrations/providers/aws"
import { awsProps } from "../../integrations/providers/aws-fixtures"
import { AwsCardMessage as AwsMsg, CreateAwsConnection } from "../../integrations/providers/aws-model"
import { awsStatus, MODULES_INFO, PENDING } from "../../integrations/providers/aws-states"
import { gcpCardImpl } from "../../integrations/providers/gcp"
import { GCP_HEALTHY, gcpStatus } from "../../integrations/providers/gcp-data"
import { GcpCardDef } from "../../integrations/providers/gcp-def"
import { gcpProps } from "../../integrations/providers/gcp-fixtures"
import { GcpCardMessage as GcpMsg } from "../../integrations/providers/gcp-model"
import { CreateGcpConnector, ReadGcpRemoved } from "../../integrations/providers/gcp-queries"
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

const psStory = (status: typeof PS_LIVE) =>
	Effect.map(
		Story.make(PlanetscaleCardDef.make(planetscaleCardImpl), { ...planetscaleProps({}), flow: flow() }),
		(s) => {
			s.loaded("status", status)
			s.loaded("databases", PS_DATABASES)
			s.loaded("organizations", PS_ORGANIZATIONS)
			return s
		},
	)

describe("PlanetScale flow", () => {
	it("a service token is checked by PlanetScale, and a rejection says nothing was saved", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* psStory(PS_LIVE)
					s.send(PsMsg.SelectedMetricsMethod({ method: "service_token" }))
					s.send(PsMsg.ChangedToken({ field: "id", value: " tok_7kq2 " }))
					s.send(PsMsg.SubmittedToken())
					expect(s.pending).toHaveLength(0)
					s.send(PsMsg.ChangedToken({ field: "secret", value: "pscale_tkn_abc" }))
					s.send(PsMsg.SubmittedToken()).expectExact(SetPlanetscaleMetricsToken)
					expect(argsOf(s)).toEqual([{ tokenId: "tok_7kq2", tokenSecret: "pscale_tkn_abc" }])
					s.fail(SetPlanetscaleMetricsToken, FAILURE)
					expect(s.model.tokenError).toBe(FAILURE.message)
					expect(s.model.tokenSecret.value).toBe("pscale_tkn_abc")
					s.send(PsMsg.SubmittedToken()).expectExact(SetPlanetscaleMetricsToken)
					s.resolve(SetPlanetscaleMetricsToken, Component.noop)
					expect(s.model.tokenError).toBeNull()
					expect(s.model.tokenSecret.value).toBe("")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a bound organization seeds Choose data, so Save sends it with its branch filter", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* psStory(PS_LIVE)
					s.send(PsMsg.ChangedBranches({ field: "include", value: "main" }))
					s.send(PsMsg.SubmittedOrganization()).expectExact(SelectPlanetscaleOrganization)
					expect(argsOf(s)).toEqual([
						{
							organization: PS_LIVE.organization,
							includeBranches: ["main"],
							excludeBranches: PS_LIVE.scrape_target?.exclude_branches ?? [],
						},
					])
					s.resolve(SelectPlanetscaleOrganization, Component.noop).expectExact(ShowToast)
					s.resolve(ShowToast, Component.noop)
					expect(s.model.isSelecting).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a grant over several organizations saves the one picked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* psStory(PS_PENDING_ORG)
					s.send(PsMsg.SubmittedOrganization())
					expect(s.pending).toHaveLength(0)
					s.send(PsMsg.SelectedOrganization({ name: "acme-labs" }))
					s.send(PsMsg.SubmittedOrganization()).expectExact(SelectPlanetscaleOrganization)
					expect(argsOf(s)).toEqual([
						{ organization: "acme-labs", includeBranches: [], excludeBranches: [] },
					])
					s.resolve(SelectPlanetscaleOrganization, Component.noop).expectExact(ShowToast)
					s.resolve(ShowToast, Component.noop)
					expect(s.model.isSelecting).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})

const gcpStory = (status: typeof GCP_HEALTHY) =>
	Effect.map(Story.make(GcpCardDef.make(gcpCardImpl), { ...gcpProps(), flow: flow() }), (s) => {
		s.resolve(ReadGcpRemoved, [])
		s.loaded("status", status)
		return s
	})

describe("Google Cloud flow", () => {
	it("a scope is created only with valid IDs; a new kind of scope starts its ID over", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* gcpStory(gcpStatus([]))
					s.send(GcpMsg.ChangedScopeField({ field: "scopeId", value: "Acme Prod!" }))
					s.send(GcpMsg.SubmittedCreate())
					expect(s.pending).toHaveLength(0)
					s.send(GcpMsg.PickedScopeType({ value: "folder" }))
					expect(s.model.draft?.scopeType).toBe("folder")
					expect(s.model.draft?.scopeId.value).toBe("")
					s.send(GcpMsg.PickedScopeType({ value: "project" }))
					s.send(GcpMsg.ChangedScopeField({ field: "scopeId", value: "acme-prod" }))
					s.send(GcpMsg.SubmittedCreate()).expectExact(CreateGcpConnector)
					expect(argsOf(s)).toEqual([
						{
							request: expect.objectContaining({
								scope_type: "project",
								scope_id: "acme-prod",
							}),
						},
					])
					expect(s.model.draft?.isCreating).toBe(true)
					s.fail(CreateGcpConnector, FAILURE)
					expect(s.model.draft?.isCreating).toBe(false)
					expect(s.model.draft?.createError).not.toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("once created, Go live's setup opens on the new connection and the page reads its sources again", async () => {
		const connector = Arr.getUnsafe(GCP_HEALTHY.connectors, 0)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* gcpStory(gcpStatus([]))
					s.send(GcpMsg.ChangedScopeField({ field: "scopeId", value: "acme-prod" }))
					s.send(GcpMsg.SubmittedCreate()).expectExact(CreateGcpConnector)
					s.resolve(CreateGcpConnector, connector)
					s.emitted(ProviderCardEvents.WroteSource())
					expect(s.model.draft?.created?.id).toBe(connector.id)
					expect(s.model.configure?.id).toBe(connector.id)
					expect(s.model.configure?.opened).not.toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})
})

const NO_ACCOUNTS = awsStatus([], { modules: MODULES_INFO })

const awsStory = (status: typeof NO_ACCOUNTS) =>
	Effect.map(Story.make(AwsCardDef.make(awsCardImpl), { ...awsProps({}), flow: flow() }), (s) => {
		s.loaded("status", status)
		return s
	})

describe("AWS flow", () => {
	it("an account ID that is not 12 digits says so and sends nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* awsStory(NO_ACCOUNTS)
					s.send(AwsMsg.ChangedAccountId({ value: "1234" }))
					s.send(AwsMsg.SubmittedAccount())
					expect(s.pending).toHaveLength(0)
					expect(s.model.createError).toBe("An AWS account ID is 12 digits.")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a ticked module the org is offered is asked for; the made connection's role setup opens", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* awsStory(NO_ACCOUNTS)
					s.send(AwsMsg.ChangedAccountId({ value: "1234 5678 9012" }))
					s.send(AwsMsg.ToggledNewModule({ module: "cost" }))
					s.send(AwsMsg.SubmittedAccount()).expectExact(CreateAwsConnection)
					expect(argsOf(s)).toEqual([
						{ request: { account_id: "123456789012", modules: ["cost"] } },
					])
					s.resolve(CreateAwsConnection, PENDING)
					s.emitted(ProviderCardEvents.WroteSource())
					expect(s.model.flowId).toBe(PENDING.id)
					expect(s.model.setupId).toBe(PENDING.id)
					expect(s.model.isCreating).toBe(false)
					// The role script is read for the new connection.
					s.keepPending("setup")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org the module is not offered to sends nothing new; a refused create keeps the form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* awsStory(awsStatus([]))
					s.send(AwsMsg.ChangedAccountId({ value: "123456789012" }))
					s.send(AwsMsg.ToggledNewModule({ module: "cost" }))
					s.send(AwsMsg.SubmittedAccount()).expectExact(CreateAwsConnection)
					expect(argsOf(s)).toEqual([{ request: { account_id: "123456789012" } }])
					s.fail(CreateAwsConnection, "That account is already connected.")
					expect(s.model.createError).toBe("That account is already connected.")
					expect(s.model.flowId).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})
})
