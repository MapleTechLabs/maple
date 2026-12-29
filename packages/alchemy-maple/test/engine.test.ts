// BOUNDARY: The fake HTTP service models JSON documents owned by the Maple API.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Layer, Option, Redacted, Schema, Array as Arr, String as Str } from "effect"
import { noopSession } from "alchemy/Report"
import { adopt } from "alchemy/AdoptPolicy"

import * as Core from "@alchemy.run/test/Core"
import * as Provider from "alchemy/Provider"
import * as State from "alchemy/State"
import * as Drift from "alchemy/Drift"
import { ApiKey, ApiKeyProvider } from "../src/ApiKey"
import { Dashboard, DashboardProvider } from "../src/Dashboard"
import { AlertRule, AlertRuleProvider, type AlertRuleProps } from "../src/AlertRule"
import { AlertDestination, AlertDestinationProvider } from "../src/AlertDestination"
import {
	OnCallSchedule,
	OnCallScheduleProvider,
	EscalationChain,
	EscalationChainProvider,
} from "../src/OnCall"
import { Providers } from "../src/Providers"
import { MapleApi, type MapleApiContract } from "../src/MapleApi"
import { makeMapleApiResponseError, MapleApiTransportError, MapleErrorTags } from "../src/errors"
import { V2AlertRuleCreateParams } from "@maple/domain/http/v2"

type Document = Record<string, unknown> & { id: string; name: string }
const decodeBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

const makeHarness = (loseResponseFor?: string) => {
	const documents = new Map<string, Document>()
	const calls: Array<{ method: string; path: string; body?: unknown }> = []
	let sequence = 0
	const collectionPath = (path: string) =>
		Str.slice(
			0,
			Option.getOrElse(Str.lastIndexOf("/")(path), () => -1),
		)(path)
	const missingTag = (path: string) => {
		if (Str.startsWith("/v2/api_keys/")(path)) return MapleErrorTags.apiKeyNotFound
		if (Str.startsWith("/v2/dashboards/")(path)) return MapleErrorTags.dashboardNotFound
		if (Str.startsWith("/v2/alerts/rules/")(path)) return MapleErrorTags.alertRuleNotFound
		if (Str.startsWith("/v2/alerts/oncall_schedules/")(path)) return MapleErrorTags.onCallScheduleNotFound
		if (Str.startsWith("/v2/alerts/escalation_chains/")(path))
			return MapleErrorTags.escalationChainNotFound
		return MapleErrorTags.alertDestinationNotFound
	}
	const missing = (path: string) =>
		makeMapleApiResponseError(404, {
			_tag: missingTag(path),
			type: "not_found_error",
			code: "resource_missing",
			title: "Not found",
			message: path,
			retryable: false,
			recovery: "none",
		})
	const insert = (path: string, body: Record<string, unknown>) => {
		const id = `item_${++sequence}`
		const document: Document = {
			id,
			name: String(body.name),
			description: null,
			tags: [],
			time_range: { type: "relative", value: "12h" },
			widgets: [],
			sections: [],
			variables: [],
			refresh_interval_seconds: null,
			enabled: true,
			channel_label: null,
			key_prefix: `maple_ak_${id}`,
			revoked: false,
			...body,
		}
		documents.set(`${path}/${id}`, structuredClone(document))
		return { ...structuredClone(document), secret: `maple_ak_secret_${id}` }
	}
	const api: MapleApiContract = {
		get: (path) =>
			Effect.suspend((): ReturnType<MapleApiContract["get"]> => {
				calls.push({ method: "GET", path })
				if (Str.includes("?")(path))
					return Effect.succeed({
						data: Arr.map(
							Arr.filter(
								[...documents.entries()],
								([key]) => collectionPath(key) === Str.split("?")(path)[0],
							),
							([, doc]) => structuredClone(doc),
						),
						has_more: false,
						next_cursor: null,
					})
				const doc = documents.get(path)
				return doc ? Effect.succeed(structuredClone(doc)) : Effect.fail(missing(path))
			}),
		post: (path, body) =>
			Effect.suspend((): ReturnType<MapleApiContract["post"]> => {
				calls.push({ method: "POST", path, body })
				if (Str.endsWith("/roll")(path)) {
					const old = documents.get(Str.slice(0, -5)(path))
					if (!old) return Effect.fail(missing(path))
					const { id: _id, key_prefix: _prefix, ...props } = old
					const next = insert("/v2/api_keys", props)
					old.revoked = true
					return Effect.succeed(next)
				}
				const item = insert(path, decodeBody(body))
				if (path === loseResponseFor) {
					loseResponseFor = undefined
					return Effect.fail(
						new MapleApiTransportError({
							message: "Response lost after create",
							cause: new Error("Connection closed"),
						}),
					)
				}
				return Effect.succeed(item)
			}),
		patch: (path, body) =>
			Effect.suspend(() => {
				calls.push({ method: "PATCH", path, body })
				const old = documents.get(path)
				if (!old) return Effect.fail(missing(path))
				const next = { ...old, ...decodeBody(body) }
				documents.set(path, structuredClone(next))
				return Effect.succeed(structuredClone(next))
			}),
		put: (path, body) =>
			Effect.suspend(() => {
				calls.push({ method: "PUT", path, body })
				return Effect.fail(missing(path))
			}),
		delete: (path) =>
			Effect.suspend(() => {
				calls.push({ method: "DELETE", path })
				const old = documents.get(path)
				if (!old) return Effect.fail(missing(path))
				if (Str.startsWith("/v2/api_keys/")(path)) old.revoked = true
				else documents.delete(path)
				return Effect.void
			}),
		upload: (path) => Effect.die(`unexpected upload ${path}`),
	}
	const providers = Layer.effect(
		Providers,
		Provider.collection([
			ApiKey,
			Dashboard,
			AlertRule,
			AlertDestination,
			OnCallSchedule,
			EscalationChain,
		]),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				ApiKeyProvider(),
				DashboardProvider(),
				AlertRuleProvider(),
				AlertDestinationProvider(),
				OnCallScheduleProvider(),
				EscalationChainProvider(),
			),
		),
		Layer.provide(Layer.succeed(MapleApi, api)),
	)
	const options = { providers, state: State.inMemoryState(), stage: "test", adopt: false, dev: false }
	return {
		api,
		calls,
		documents,
		insert,
		stack: (name: string, stage = "test") => Core.scratchStack({ ...options, stage }, name),
		run: <A>(effect: Core.TestEffect<A>) => Core.toEffect(effect, options),
		sync: (stack: Core.ScratchStack, stage = "test", dryRun = false) =>
			Core.withProviders(
				(dryRun
					? Drift.detect({ name: stack.name, stage })
					: Drift.repair({ name: stack.name, stage })
				).pipe(Effect.provide(stack.state)),
				{ ...options, stage },
				stack.name,
			),
	}
}

const ruleProps: AlertRuleProps = {
	name: "Checkout errors",
	severity: "critical",
	signal_type: "error_rate",
	comparator: "gt",
	threshold: 0.05,
	window_minutes: 5,
	destination_ids: [],
}

describe("Alchemy engine lifecycle", () => {
	it.effect.each(["", "Ops"])("clears %j paging descriptions without repeat writes", (initial) => {
		const h = makeHarness()
		return Effect.gen(function* () {
			const schedules = yield* OnCallSchedule.Provider
			const chains = yield* EscalationChain.Provider
			const state = (id: string) => ({
				id,
				fqn: id,
				instanceId: id,
				session: noopSession,
				bindings: [],
				olds: undefined,
				output: undefined,
			})
			const schedule = {
				...state("schedule"),
				news: {
					name: "Primary",
					description: "",
					time_zone: "Europe/Stockholm",
					layers: [
						{
							name: "Daily",
							participants: ["user_ana"],
							starts_at: "2026-01-05T08:00:00Z",
							rotation: { kind: "daily", handoff_time: "09:00" },
						},
					],
				} as const,
			}
			const chain = {
				...state("chain"),
				news: {
					name: "Page",
					description: "",
					steps: [{ wait_minutes: 5, targets: [{ type: "user", user_id: "user_ana" }] }],
				} as const,
			}
			let primary = yield* schedules.reconcile({
				...schedule,
				news: { ...schedule.news, description: initial },
			})
			let page = yield* chains.reconcile({ ...chain, news: { ...chain.news, description: initial } })
			expect(primary.configuration.description).toBe(initial || null)
			expect(page.configuration.description).toBe(initial || null)
			const schedulePath = `/v2/alerts/oncall_schedules/${primary.scheduleId}`
			const chainPath = `/v2/alerts/escalation_chains/${page.chainId}`
			for (const description of [initial, ""]) {
				primary = yield* schedules.reconcile({
					...schedule,
					olds: { ...schedule.news, description },
					output: primary,
				})
				page = yield* chains.reconcile({
					...chain,
					olds: { ...chain.news, description },
					output: page,
				})
				expect(primary.configuration.description).toBeNull()
				expect(page.configuration.description).toBeNull()
			}
			const patches = Arr.filter(h.calls, (call) => call.method === "PATCH")
			expect(Arr.filter(h.calls, (call) => call.method === "POST")).toHaveLength(2)
			expect(Arr.map(patches, (call) => call.path)).toEqual(initial ? [schedulePath, chainPath] : [])
			expect(h.documents.get(schedulePath)?.description).toBe("[alchemy:schedule]")
			expect(h.documents.get(chainPath)?.description).toBe("[alchemy:chain]")
		}).pipe(
			Effect.provide(Layer.merge(OnCallScheduleProvider(), EscalationChainProvider())),
			Effect.provideService(MapleApi, h.api),
		)
	})

	it.live("recovers a committed POST after a lost response without matching by name", () => {
		const path = "/v2/alerts/escalation_chains"
		const h = makeHarness(path)
		const stack = h.stack("interrupted")
		const props = {
			name: "Page primary",
			description: "Ops",
			steps: [{ wait_minutes: 5, targets: [{ type: "user", user_id: "user_ana" }] }],
		} as const
		const other = h.insert(path, props)
		const program = Effect.gen(function* () {
			const chain = yield* EscalationChain("page", props)
			return chain.chainId
		})
		return h.run(
			Effect.gen(function* () {
				expect(Exit.isFailure(yield* Effect.exit(stack.deploy(program)))).toBe(true)
				const id = yield* stack.deploy(program)
				expect(id).not.toBe(other.id)
				expect(Arr.filter(h.calls, (call) => call.method === "POST")).toHaveLength(1)
				expect(h.documents.get(`${path}/${id}`)?.description).toMatch(/^Ops\n\[alchemy:/)
				yield* stack.destroy()
				expect([...h.documents.keys()]).toEqual([`${path}/${other.id}`])
			}),
		)
	})
	it.live(
		"resolves the paging graph, repairs baseline drift and removes resources in reverse order",
		() => {
			const h = makeHarness()
			const stack = h.stack("paging")
			const program = (name: string) =>
				Effect.gen(function* () {
					const schedule = yield* OnCallSchedule("primary", {
						name,
						time_zone: "Europe/Stockholm",
						layers: [
							{
								name: "Weeknights",
								participants: ["user_ana", "user_ben"],
								starts_at: "2026-01-05T17:00:00+01:00",
								rotation: { kind: "custom", length_hours: 12 },
								restrictions: [
									{ weekdays: ["mon", "tue"], start_time: "17:00", end_time: "05:00" },
								],
							},
						],
					})
					const chain = yield* EscalationChain("page", {
						name: "Page primary",
						steps: [
							{
								targets: [{ type: "schedule", schedule_id: schedule.scheduleId }],
								wait_minutes: 5,
							},
						],
					})
					const rule = yield* AlertRule("errors", {
						name: "Errors",
						signal_type: "error_rate",
						comparator: "gt",
						window_minutes: 5,
						thresholds: [
							{
								severity: "critical",
								value: 0.05,
								destination_ids: [],
								escalation_chain_id: chain.chainId,
							},
						],
					})
					return { schedule: schedule.scheduleId, chain: chain.chainId, rule: rule.ruleId }
				})
			return h.run(
				Effect.gen(function* () {
					const ids = yield* stack.deploy(program("Primary"))
					const schedule = `/v2/alerts/oncall_schedules/${ids.schedule}`
					const chain = `/v2/alerts/escalation_chains/${ids.chain}`
					const rule = `/v2/alerts/rules/${ids.rule}`
					expect(h.documents.get(chain)?.steps).toMatchObject([
						{ targets: [{ schedule_id: ids.schedule }] },
					])
					expect(h.documents.get(rule)?.thresholds).toMatchObject([
						{ escalation_chain_id: ids.chain },
					])
					h.calls.length = 0
					yield* stack.deploy(program("Primary"))
					const original = h.documents.get(schedule)!
					h.documents.set(schedule, {
						...original,
						on_call_now: "user_ben",
						chain_ids: [ids.chain],
					})
					yield* h.sync(stack)
					expect(Arr.filter(h.calls, (call) => call.method !== "GET")).toEqual([])
					h.documents.set(schedule, { ...original, name: "Changed in UI" })
					h.documents.set(chain, { ...h.documents.get(chain)!, name: "Changed in UI" })
					yield* h.sync(stack)
					expect(h.documents.get(schedule)?.name).toBe("Primary")
					const patches = Arr.filter(h.calls, (call) => call.method === "PATCH")
					expect(patches).toHaveLength(2)
					expect(patches).toContainEqual({
						method: "PATCH",
						path: schedule,
						body: { name: "Primary" },
					})
					expect(patches).toContainEqual({
						method: "PATCH",
						path: chain,
						body: { name: "Page primary" },
					})
					// An operator detaches the rule and removes both paging resources.
					h.documents.set(rule, {
						...h.documents.get(rule)!,
						thresholds: [
							{
								severity: "critical",
								value: 0.05,
								destination_ids: ["dest_ops"],
								escalation_chain_id: null,
							},
						],
					})
					h.documents.delete(chain)
					h.documents.delete(schedule)
					h.calls.length = 0
					yield* stack.deploy(program("Primary"))
					expect(Arr.filter(h.calls, (call) => call.method !== "GET")).toEqual([])
					expect(h.documents.has(schedule)).toBe(false)
					expect(h.documents.has(chain)).toBe(false)
					const next = yield* stack.deploy(program("Renamed"))
					const newChain = `/v2/alerts/escalation_chains/${next.chain}`
					const newSchedule = `/v2/alerts/oncall_schedules/${next.schedule}`
					expect(h.documents.get(newSchedule)?.name).toBe("Renamed")
					expect(h.documents.get(newChain)?.steps).toMatchObject([
						{ targets: [{ schedule_id: next.schedule }] },
					])
					expect(h.documents.get(rule)?.thresholds).toMatchObject([
						{ escalation_chain_id: next.chain },
					])
					yield* stack.destroy()
					expect(Arr.filter(h.calls, (call) => call.method === "DELETE")).toMatchObject([
						{ path: rule },
						{ path: newChain },
						{ path: newSchedule },
					])
				}),
			)
		},
	)

	it.live(
		"replaces an API key when upstream outputs change, applying reduced scopes and revoking the old key",
		() => {
			const h = makeHarness()
			const stack = h.stack("keys")
			const program = (name: string, scopes?: string[]) =>
				Effect.gen(function* () {
					const dashboard = yield* Dashboard("name", { name })
					const key = yield* ApiKey("key", {
						name: dashboard.name,
						...Option.match(Option.fromUndefinedOr(scopes), {
							onNone: () => undefined,
							onSome: (scopes) => ({ scopes }),
						}),
					})
					return { id: key.keyId, secret: key.secret }
				})
			return h.run(
				Effect.gen(function* () {
					const initial = yield* stack.deploy(program("old"))
					const plan = yield* stack.plan(program("new", ["dashboards:read"]))
					expect(plan.resources.key?.action).toBe("replace")
					const updated = yield* stack.deploy(program("new", ["dashboards:read"]))
					expect(updated.id).not.toBe(initial.id)
					expect(Redacted.value(updated.secret)).not.toBe(Redacted.value(initial.secret))
					expect(h.documents.get(`/v2/api_keys/${updated.id}`)).toMatchObject({
						name: "new",
						scopes: ["dashboards:read"],
					})
					expect(h.documents.get(`/v2/api_keys/${initial.id}`)?.revoked).toBe(true)
					expect(
						(yield* stack.plan(program("new", ["dashboards:read"]))).resources.key?.action,
					).toBe("noop")
				}),
			)
		},
	)

	it.live("refuses to move a deployed dashboard to another ID", () => {
		const h = makeHarness()
		const stack = h.stack("dashboard-identity")
		const first = h.insert("/v2/dashboards", { name: "First" })
		const second = h.insert("/v2/dashboards", { name: "Second" })
		return h.run(
			Effect.gen(function* () {
				yield* stack.deploy(Dashboard("health", { dashboardId: first.id, name: "Health" }))
				const exit = yield* Effect.exit(
					stack.deploy(Dashboard("health", { dashboardId: second.id, name: "Health" })),
				)
				expect(Exit.isFailure(exit)).toBe(true)
				expect(h.documents.get(`/v2/dashboards/${first.id}`)).toMatchObject({ name: "Health" })
				expect(h.documents.get(`/v2/dashboards/${second.id}`)).toMatchObject({ name: "Second" })
				expect(
					Arr.filter(h.calls, (call) => call.method === "POST" || call.method === "DELETE"),
				).toEqual([])
			}),
		)
	})

	it.live("fails adoption of a missing dashboard instead of creating a substitute", () => {
		const h = makeHarness()
		return h.run(
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					h
						.stack("missing-dashboard")
						.deploy(Dashboard("health", { dashboardId: "dash_missing", name: "Health" })),
				)
				expect(Exit.isFailure(exit)).toBe(true)
				expect(h.documents.size).toBe(0)
				expect(h.calls).toEqual([{ method: "GET", path: "/v2/dashboards/dash_missing" }])
			}),
		)
	})

	it.live("clears a scope field dropped from props, so it cannot clash with its replacement", () => {
		const h = makeHarness()
		const stack = h.stack("rule-scope")
		return h.run(
			Effect.gen(function* () {
				const base = {
					name: "Checkout errors",
					severity: "critical" as const,
					signal_type: "error_rate" as const,
					comparator: "gt" as const,
					threshold: 0.05,
					window_minutes: 5,
					destination_ids: [],
				}
				const named = { ...base, service_names: ["checkout"], alert_on_no_data: true }
				const output = yield* stack.deploy(AlertRule("errors", named))
				yield* stack.deploy(AlertRule("errors", { ...base, group_by: ["service.name"] }))
				expect(h.documents.get(`/v2/alerts/rules/${output.ruleId}`)).toMatchObject({
					service_names: [],
					group_by: ["service.name"],
					alert_on_no_data: false,
				})
			}),
		)
	})

	it.live("recovers its own rule after lost state and rejects another stack or stage", () => {
		const h = makeHarness()
		return h.run(
			Effect.gen(function* () {
				const original = yield* h.stack("owner").deploy(AlertRule("errors", ruleProps))
				const recovered = yield* h.stack("owner").deploy(AlertRule("errors", ruleProps))
				expect(recovered.ruleId).toBe(original.ruleId)
				for (const other of [h.stack("other"), h.stack("owner", "production")]) {
					h.calls.length = 0
					const exit = yield* Effect.exit(
						other.deploy(AlertRule("errors", { ...ruleProps, threshold: 0.9 })),
					)
					expect(Exit.isFailure(exit)).toBe(true)
					expect(Arr.every(h.calls, (call) => call.method === "GET")).toBe(true)
					yield* other.destroy()
					expect(h.documents.get(`/v2/alerts/rules/${original.ruleId}`)?.threshold).toBe(0.05)
				}
			}),
		)
	})

	it.live(
		"requires explicit adoption of unowned rules and protects them from the former owner after takeover",
		() => {
			const h = makeHarness()
			const original = h.insert("/v2/alerts/rules", { ...ruleProps, tags: ["keep"] })
			const owner = h.stack("adopter")
			return h.run(
				Effect.gen(function* () {
					expect(
						Exit.isFailure(yield* Effect.exit(owner.deploy(AlertRule("errors", ruleProps)))),
					).toBe(true)
					const adopted = yield* owner.deploy(AlertRule("errors", ruleProps).pipe(adopt(true)))
					expect(adopted.ruleId).toBe(original.id)
					const firstTags = h.documents.get(`/v2/alerts/rules/${original.id}`)!.tags
					expect(firstTags).toContain("keep")
					const taker = h.stack("takeover")
					yield* taker.deploy(
						AlertRule("errors", { ...ruleProps, threshold: 0.2 }).pipe(adopt(true)),
					)
					expect(h.documents.get(`/v2/alerts/rules/${original.id}`)!.tags).not.toEqual(firstTags)
					h.calls.length = 0
					expect(Exit.isFailure(yield* Effect.exit(owner.destroy()))).toBe(true)
					expect(Arr.some(h.calls, (call) => call.method === "DELETE")).toBe(false)
					expect(h.documents.has(`/v2/alerts/rules/${original.id}`)).toBe(true)
					yield* taker.destroy()
					expect(h.documents.has(`/v2/alerts/rules/${original.id}`)).toBe(false)
				}),
			)
		},
	)

	it.live("checks ownership at apply when unresolved destination inputs prevent a plan-time read", () => {
		const h = makeHarness()
		const foreign = h.insert("/v2/alerts/rules", { ...ruleProps })
		const program = Effect.gen(function* () {
			const destination = yield* AlertDestination("hook", {
				type: "webhook",
				name: "Hook",
				url: "https://example.com/hook",
			})
			return yield* AlertRule("errors", { ...ruleProps, destination_ids: [destination.destinationId] })
		})
		return h.run(
			Effect.gen(function* () {
				const stack = h.stack("late-collision")
				expect((yield* stack.plan(program)).resources.errors?.action).toBe("create")
				expect(Exit.isFailure(yield* Effect.exit(stack.deploy(program)))).toBe(true)
				expect(h.documents.get(`/v2/alerts/rules/${foreign.id}`)?.destination_ids).toEqual([])
				yield* stack.destroy()
				expect(h.documents.has(`/v2/alerts/rules/${foreign.id}`)).toBe(true)
			}),
		)
	})

	it.live(
		"resolves destination URLs and secrets from upstream outputs and replaces immutable channel types",
		() => {
			const h = makeHarness()
			const stack = h.stack("destination-inputs")
			const program = (url: string, rotate: number, pagerduty = false) =>
				Effect.gen(function* () {
					const source = yield* Dashboard("url", { name: url })
					const key = yield* ApiKey("secret", { name: "signing", rotate })
					const destination = yield* AlertDestination(
						"hook",
						pagerduty
							? { type: "pagerduty", name: "On call", integration_key: key.secret }
							: {
									type: "webhook",
									name: "On call",
									url: source.name,
									signing_secret: key.secret,
								},
					)
					return { destinationId: destination.destinationId, secret: key.secret }
				})
			return h.run(
				Effect.gen(function* () {
					const initial = yield* stack.deploy(program("https://example.com/old", 1))
					const updated = yield* stack.deploy(program("https://example.com/new", 2))
					expect(updated.destinationId).toBe(initial.destinationId)
					expect(h.documents.get(`/v2/alerts/destinations/${updated.destinationId}`)).toMatchObject(
						{
							url: "https://example.com/new",
							signing_secret: Redacted.value(updated.secret),
						},
					)
					expect(
						(yield* stack.plan(program("https://example.com/new", 3, true))).resources.hook
							?.action,
					).toBe("replace")
					const replaced = yield* stack.deploy(program("https://example.com/new", 3, true))
					expect(replaced.destinationId).not.toBe(initial.destinationId)
					expect(h.documents.has(`/v2/alerts/destinations/${initial.destinationId}`)).toBe(false)
				}),
			)
		},
	)

	it.live("clears a webhook signing secret that was removed from the props", () => {
		const h = makeHarness()
		const stack = h.stack("destination-unsigned")
		const hook = { type: "webhook", name: "Hook", url: "https://example.com/hook" } as const
		return h.run(
			Effect.gen(function* () {
				const { destinationId } = yield* stack.deploy(
					AlertDestination("hook", { ...hook, signing_secret: "shh" }),
				)
				yield* stack.deploy(AlertDestination("hook", hook))
				expect(h.documents.get(`/v2/alerts/destinations/${destinationId}`)?.signing_secret).toBe("")
				h.calls.length = 0
				yield* stack.deploy(AlertDestination("hook", { ...hook, name: "Renamed" }))
				const patch = Option.getOrThrow(Arr.findFirst(h.calls, (call) => call.method === "PATCH"))
				expect(patch.body).not.toHaveProperty("signing_secret")
			}),
		)
	})

	it.live(
		"fits ownership into the API tag limits and rejects reserved or excess tags before writing",
		() => {
			const h = makeHarness()
			const stack = h.stack("tags")
			const tags = Array.from({ length: 19 }, (_, i) => `team-${i}`)
			return h.run(
				Effect.gen(function* () {
					yield* stack.deploy(AlertRule("errors", { ...ruleProps, tags }))
					const createdBody = Option.getOrThrow(
						Arr.findFirst(h.calls, (call) => call.method === "POST"),
					).body
					yield* Schema.decodeUnknownEffect(V2AlertRuleCreateParams)(createdBody)
					expect(decodeBody(createdBody).tags).toEqual([
						...tags,
						expect.stringMatching(/^alchemy:[a-f0-9]{24}$/),
					])
					for (const invalidTags of [[...tags, "overflow"], [" Alchemy:reserved "]]) {
						h.calls.length = 0
						expect(
							Exit.isFailure(
								yield* Effect.exit(
									stack.deploy(AlertRule("errors", { ...ruleProps, tags: invalidTags })),
								),
							),
						).toBe(true)
						expect(Arr.every(h.calls, (call) => call.method === "GET")).toBe(true)
					}
				}),
			)
		},
	)
})
