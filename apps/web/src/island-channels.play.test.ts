// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Every app request and chrome report, run through its real Layer, lands in the outbox as the
// report the island turns into a root message; every root event reaches the page as its message.
import { Component, UiSchema } from "effect/ui"
import { Play, TestHost } from "effect/ui/testing"
import { Array as Arr, Effect, Layer, Option, PubSub, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { PageRequest } from "./page-context"
import {
	appRequestsLayer,
	LeavePage,
	Navigate,
	PinNamespace,
	ReadInfraSurfaces,
	ReconnectOrgCollections,
	RefreshCustomer,
	ShowToast,
} from "./app-requests"
import { onIslandEvents, reportBlocking, reportBreadcrumbs, reportSource, reportTopbar } from "./chrome"
import { Inbox, type IslandEvent, type IslandReport, Outbox } from "./outbox"

const Request = Schema.Literals(["toast", "navigate", "leave", "pin", "infra", "reconnect", "customer"])

const ProbeMessage = UiSchema.TaggedEnum({
	Requested: { request: Request },
	ChangedDraft: { isDirty: Schema.Boolean },
	HeardBlockedNavigation: { url: Schema.String },
	HeardToastAction: { actionId: Schema.String },
	HeardRevived: {},
	HeardSettledInfra: {},
	HeardTopbar: { event: Schema.String },
})

const TopbarProps = Schema.Struct({ isSaving: Schema.Boolean })

/** A page that asks for each app request on cue, reports its chrome, and logs what it hears. */
const Probe = Component.define({
	name: "IslandProbe",
	model: Schema.Struct({ isDirty: Schema.Boolean, heard: Schema.Array(Schema.String) }),
	message: ProbeMessage,
})
	.make({
		init: () => ({ isDirty: false, heard: [] }),
		update: ($, message) =>
			ProbeMessage.match(message, {
				Requested: ({ request }) => {
					switch (request) {
						case "toast":
							return $.run(
								ShowToast.make({
									type: "success",
									title: "Widget removed",
									description: "",
									action: { label: "Undo", actionId: "undo" },
								}),
							)
						case "navigate":
							return $.run(
								Navigate.make({
									url: "/dashboards",
									isReplace: false,
									toast: { type: "success", title: "Imported", description: "" },
									refreshesCustomer: true,
								}),
							)
						case "leave":
							return $.run(LeavePage.make({ url: "/alerts", isReplace: false }))
						case "pin":
							return $.run(PinNamespace.make({ maybeNamespace: Option.some("payments") }))
						case "infra":
							return $.run(ReadInfraSurfaces.make({}))
						case "reconnect":
							return $.run(ReconnectOrgCollections.make({}))
						case "customer":
							return $.run(RefreshCustomer.make({}))
					}
				},
				ChangedDraft: ({ isDirty }) => ({ ...$.model, isDirty }),
				HeardBlockedNavigation: ({ url }) => ({
					...$.model,
					heard: [...$.model.heard, `blocked ${url}`],
				}),
				HeardToastAction: ({ actionId }) => ({
					...$.model,
					heard: [...$.model.heard, `toast ${actionId}`],
				}),
				HeardRevived: () => ({ ...$.model, heard: [...$.model.heard, "revived"] }),
				HeardSettledInfra: () => ({ ...$.model, heard: [...$.model.heard, "settled"] }),
				HeardTopbar: ({ event }) => ({ ...$.model, heard: [...$.model.heard, `topbar ${event}`] }),
			}),
		subscriptions: ($) => [
			reportBreadcrumbs([{ label: "Dashboards", href: "/dashboards" }, { label: "Latency" }]),
			reportBlocking($.model.isDirty),
			reportSource({ _tag: "Id", sourceId: "src_1" }),
			reportTopbar(TopbarProps, { isSaving: $.model.isDirty }),
			onIslandEvents<typeof ProbeMessage.Type, string>({
				blockedNavigation: (url) => ProbeMessage.HeardBlockedNavigation({ url }),
				toastAction: (actionId) => ProbeMessage.HeardToastAction({ actionId }),
				revived: () => ProbeMessage.HeardRevived(),
				infraSurfacesSettled: () => ProbeMessage.HeardSettledInfra(),
				topbar: { events: Schema.String, handle: (event) => ProbeMessage.HeardTopbar({ event }) },
			}),
		],
		view: (h) => h.el("div"),
	})
	.pipe(Component.provide([...appRequestsLayer]))

/**
 * Mounts the probe with a recording outbox and an inbox the test publishes to. Play settles
 * the mount, and its end check fails a test on a crash or problem after the last step.
 */
const mounted = Effect.gen(function* () {
	const reports: Array<IslandReport> = []
	const inbox = yield* PubSub.unbounded<IslandEvent>()
	const play = yield* Play.make(Probe, {}).pipe(
		Effect.provide(
			Layer.merge(
				Outbox.make((report) => reports.push(report)),
				Inbox.fromPubSub(inbox),
			),
		),
	)
	return { root: play.root, inbox, reports }
})

const run = <E>(steps: Effect.Effect<void, E, TestHost.TestHost | Scope.Scope>) =>
	Effect.runPromise(steps.pipe(Effect.scoped, Effect.provide(TestHost.layer())))

describe("island channels", () => {
	it("reports the page's chrome when it mounts", () =>
		run(
			Effect.gen(function* () {
				const { reports } = yield* mounted
				assert.deepStrictEqual(
					Arr.filter(reports, (report) => report._tag !== "Request"),
					[
						{
							_tag: "Breadcrumbs",
							entries: [{ label: "Dashboards", href: "/dashboards" }, { label: "Latency" }],
						},
						{ _tag: "Blocking", isBlocking: false },
						{ _tag: "Source", source: { _tag: "Id", sourceId: "src_1" } },
						{ _tag: "Topbar", json: '{"isSaving":false}' },
					],
				)
			}),
		))

	it("reports the guard and the top bar props again when the Model changes", () =>
		run(
			Effect.gen(function* () {
				const { root, reports } = yield* mounted
				reports.length = 0
				root.send(ProbeMessage.ChangedDraft({ isDirty: true }))
				yield* TestHost.settle
				assert.deepStrictEqual(reports, [
					{ _tag: "Blocking", isBlocking: true },
					{ _tag: "Topbar", json: '{"isSaving":true}' },
				])
			}),
		))

	it("writes every app request to the outbox as the root's request", () =>
		run(
			Effect.gen(function* () {
				const { root, reports } = yield* mounted
				reports.length = 0
				yield* Effect.forEach(Request.literals, (request) =>
					Effect.andThen(
						Effect.sync(() => root.send(ProbeMessage.Requested({ request }))),
						TestHost.settle,
					),
				)
				assert.deepStrictEqual(reports, [
					{
						_tag: "Toast",
						toast: {
							type: "success",
							title: "Widget removed",
							description: "",
							action: { label: "Undo", actionId: "undo" },
						},
					},
					{
						_tag: "Request",
						out: PageRequest.RequestedNavigation({
							url: "/dashboards",
							isReplace: false,
							toast: { type: "success", title: "Imported", description: "" },
							refreshesCustomer: true,
						}),
					},
					{ _tag: "Leave", url: "/alerts", isReplace: false },
					{
						_tag: "Request",
						out: PageRequest.RequestedNamespacePin({
							maybeNamespace: Option.some("payments"),
						}),
					},
					{ _tag: "Request", out: PageRequest.RequestedInfraSurfaces({ isRefresh: false }) },
					{ _tag: "Request", out: PageRequest.RequestedReconnectOrgCollections() },
					{ _tag: "Request", out: PageRequest.RequestedCustomerRefresh({}) },
				])
			}),
		))

	it("hands the root's events to the page as its messages", () =>
		run(
			Effect.gen(function* () {
				const { root, inbox } = yield* mounted
				yield* PubSub.publishAll(inbox, [
					{ _tag: "BlockedNavigation", url: "/alerts" },
					{ _tag: "ClickedToastAction", actionId: "undo" },
					{ _tag: "Revived" },
					{ _tag: "SettledInfraSurfaces" },
					{ _tag: "EmittedTopbar", event: "save" },
					// An event the page's handler turns down sends nothing.
					{ _tag: "EmittedTopbar", event: 42 },
				])
				yield* TestHost.settle
				assert.deepStrictEqual(root.model()?.heard, [
					"blocked /alerts",
					"toast undo",
					"revived",
					"settled",
					"topbar save",
				])
			}),
		))
})
