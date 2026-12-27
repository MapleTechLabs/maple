// BOUNDARY: The fake HTTP service models JSON documents owned by the Maple API.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Layer, Option, Redacted, Schema, Array as Arr, String as Str } from "effect"
import { adopt } from "alchemy/AdoptPolicy"

import * as Core from "@alchemy.run/test/Core"
import * as Provider from "alchemy/Provider"
import * as State from "alchemy/State"
import * as Drift from "alchemy/Drift"
import { ApiKey, ApiKeyProvider } from "../src/ApiKey"
import { Dashboard, DashboardProvider } from "../src/Dashboard"
import { AlertRule, AlertRuleProvider, type AlertRuleProps } from "../src/AlertRule"
import { AlertDestination, AlertDestinationProvider } from "../src/AlertDestination"
import { AttributeMapping, AttributeMappingProvider } from "../src/AttributeMapping"
import { EscalationChain, EscalationChainProvider } from "../src/EscalationChain"
import { IngestRule, IngestRuleProvider } from "../src/IngestRule"
import { MaintenanceWindow, MaintenanceWindowProvider } from "../src/MaintenanceWindow"
import { OnCallSchedule, OnCallScheduleProvider } from "../src/OnCallSchedule"
import { ScrapeTarget, ScrapeTargetProvider } from "../src/ScrapeTarget"
import { Slo, SloProvider } from "../src/Slo"
import { Source, SourceProvider } from "../src/Source"
import { UptimeMonitor, UptimeMonitorProvider } from "../src/UptimeMonitor"
import { Providers } from "../src/Providers"
import { MapleApi, type MapleApiContract } from "../src/MapleApi"
import { makeMapleApiResponseError, MapleErrorTags, type MapleHttpErrorTag } from "../src/errors"
import { V2AlertRuleCreateParams } from "@maple/domain/http/v2"

type Document = Record<string, unknown> & { id: string; name: string }
const decodeBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

const otherNotFound = new Map<string, MapleHttpErrorTag>([
	["/v2/alerts/escalation_chains", MapleErrorTags.escalationChainNotFound],
	["/v2/alerts/maintenance_windows", MapleErrorTags.maintenanceWindowNotFound],
	["/v2/alerts/oncall_schedules", MapleErrorTags.onCallScheduleNotFound],
	["/v2/attribute_mappings", MapleErrorTags.attributeMappingNotFound],
	["/v2/ingest_rules", MapleErrorTags.ingestRuleNotFound],
	["/v2/slos", MapleErrorTags.sloNotFound],
	["/v2/sources", MapleErrorTags.sourceNotFound],
	["/v2/scrape_targets", MapleErrorTags.scrapeTargetNotFound],
	["/v2/uptime_monitors", MapleErrorTags.uptimeMonitorNotFound],
])

const makeHarness = () => {
	const documents = new Map<string, Document>()
	const calls: Array<{ method: string; path: string; body?: unknown }> = []
	let sequence = 0
	const collectionPath = (path: string) =>
		Str.slice(
			0,
			Option.getOrElse(Str.lastIndexOf("/")(path), () => -1),
		)(path)
	const missing = (path: string) =>
		makeMapleApiResponseError(404, {
			_tag: Str.startsWith("/v2/api_keys/")(path)
				? MapleErrorTags.apiKeyNotFound
				: Str.startsWith("/v2/dashboards/")(path)
					? MapleErrorTags.dashboardNotFound
					: Str.startsWith("/v2/alerts/rules/")(path)
						? MapleErrorTags.alertRuleNotFound
						: Option.fromUndefinedOr(otherNotFound.get(collectionPath(path))).pipe(
								Option.getOrElse(() => MapleErrorTags.alertDestinationNotFound),
							),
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
			Effect.suspend(() => {
				calls.push({ method: "POST", path, body })
				if (Str.endsWith("/roll")(path)) {
					const old = documents.get(Str.slice(0, -5)(path))
					if (!old) return Effect.fail(missing(path))
					const { id: _id, key_prefix: _prefix, ...props } = old
					const next = insert("/v2/api_keys", props)
					old.revoked = true
					return Effect.succeed(next)
				}
				return Effect.succeed(insert(path, decodeBody(body)))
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
			AttributeMapping,
			EscalationChain,
			IngestRule,
			MaintenanceWindow,
			OnCallSchedule,
			ScrapeTarget,
			Slo,
			Source,
			UptimeMonitor,
		]),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				ApiKeyProvider(),
				DashboardProvider(),
				AlertRuleProvider(),
				AlertDestinationProvider(),
				AttributeMappingProvider(),
				EscalationChainProvider(),
				IngestRuleProvider(),
				MaintenanceWindowProvider(),
				OnCallScheduleProvider(),
				ScrapeTargetProvider(),
				SloProvider(),
				SourceProvider(),
				UptimeMonitorProvider(),
			),
		),
		Layer.provide(Layer.succeed(MapleApi, api)),
	)
	const options = { providers, state: State.inMemoryState(), stage: "test", adopt: false, dev: false }
	return {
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

	const writes = (h: ReturnType<typeof makeHarness>) => Arr.filter(h.calls, (call) => call.method !== "GET")

	it.live("updates an SLO in place, clearing the props and destinations that were removed", () => {
		const h = makeHarness()
		const stack = h.stack("slo")
		const props = {
			name: "Checkout",
			service_name: "checkout",
			sli: { type: "availability" as const },
			target_percent: 99.9,
		}
		const full = {
			...props,
			environments: ["production"],
			alerting: { critical_destination_ids: ["dest_1"], warning_destination_ids: ["dest_2"] },
		}
		return h.run(
			Effect.gen(function* () {
				const { sloId } = yield* stack.deploy(Slo("checkout", full))
				h.calls.length = 0
				yield* stack.deploy(Slo("checkout", full))
				expect(writes(h)).toEqual([])
				yield* stack.deploy(
					Slo("checkout", { ...props, alerting: { critical_destination_ids: ["dest_1"] } }),
				)
				expect(writes(h)).toEqual([
					{
						method: "PATCH",
						path: `/v2/slos/${sloId}`,
						body: {
							...props,
							environments: [],
							alerting: { critical_destination_ids: ["dest_1"], warning_destination_ids: [] },
						},
					},
				])
				yield* stack.destroy()
				expect(h.documents.size).toBe(0)
			}),
		)
	})

	it.live("keeps a source's token across updates and replaces the source for another platform", () => {
		const h = makeHarness()
		const stack = h.stack("source")
		const props = {
			name: "Checkout",
			platform: "nodejs" as const,
			expires_at: "2027-06-01T02:00:00+02:00",
		}
		return h.run(
			Effect.gen(function* () {
				const created = yield* stack.deploy(Source("checkout", props))
				expect(created.secret).not.toBeNull()
				// The API returns times in UTC with milliseconds; that is not drift.
				const document = h.documents.get(`/v2/sources/${created.sourceId}`)
				if (document) document.expires_at = "2027-06-01T00:00:00.000Z"
				h.calls.length = 0
				yield* h.sync(stack)
				yield* stack.deploy(Source("checkout", props))
				expect(writes(h)).toEqual([])
				const updated = yield* stack.deploy(Source("checkout", { ...props, name: "Renamed" }))
				expect(updated).toMatchObject({ sourceId: created.sourceId, secret: created.secret })
				expect(updated.name).toBe("Renamed")
				expect(Arr.map(writes(h), (call) => call.body)).toEqual([
					{ name: "Renamed", expires_at: props.expires_at },
				])
				// A token rolled in Maple makes the stored one useless.
				const rolled = h.documents.get(`/v2/sources/${created.sourceId}`)
				if (rolled) rolled.key_prefix = "maple_src_rolled"
				const after = yield* stack.deploy(Source("checkout", { ...props, name: "Again" }))
				expect(after.secret).toBeNull()
				const replaced = yield* stack.deploy(Source("checkout", { ...props, platform: "go" }))
				expect(replaced.sourceId).not.toBe(created.sourceId)
				expect(h.documents.size).toBe(1)
			}),
		)
	})

	it.live("sends scrape credentials when a prop changes, not on every deploy", () => {
		const h = makeHarness()
		const stack = h.stack("scrape")
		const props = { name: "node", url: "https://example.com", auth_credentials: Redacted.make("t0ken") }
		return h.run(
			Effect.gen(function* () {
				const created = yield* stack.deploy(ScrapeTarget("node", props))
				const document = h.documents.get(`/v2/scrape_targets/${created.scrapeTargetId}`)
				if (document) delete document.auth_credentials
				h.calls.length = 0
				yield* h.sync(stack)
				expect(writes(h)).toEqual([])
				yield* stack.deploy(ScrapeTarget("node", { ...props, name: "node-exporter" }))
				expect(writes(h)[0]?.body).toMatchObject({ auth_credentials: "t0ken" })
			}),
		)
	})

	it.live("creates, clears a removed prop and deletes the paging and ingest resources", () => {
		const h = makeHarness()
		const stack = h.stack("documents")
		const program = (full: boolean) =>
			Effect.all([
				AttributeMapping("tenant", {
					name: "Tenant",
					source_context: "span",
					source_key: "tenant",
					target_key: "tenant.id",
					operation: "move",
					...(full ? { enabled: false } : undefined),
				}),
				EscalationChain("chain", {
					name: "Chain",
					steps: [{ targets: [{ type: "user", user_id: "user_1" }], wait_minutes: 10 }],
					...(full ? { repeat_count: 2 } : undefined),
				}),
				IngestRule("health", {
					name: "Health checks",
					signals: ["traces"],
					action: { type: "drop", keep_percent: 0 },
					...(full ? { enabled: false } : undefined),
				}),
				MaintenanceWindow("database", {
					name: "Database",
					matchers: { services: ["postgres"] },
					schedule: {
						type: "once",
						starts_at: "2027-06-01T00:00:00Z",
						ends_at: "2027-06-01T02:00:00Z",
					},
					...(full ? { reason: "Upgrade" } : undefined),
				}),
				OnCallSchedule("primary", {
					name: "Primary",
					time_zone: "Europe/Berlin",
					layers: [
						{
							name: "Primary",
							participants: ["user_1"],
							rotation: { kind: "weekly", handoff_weekday: "mon", handoff_time: "09:00" },
							starts_at: "2027-01-04T08:00:00Z",
						},
					],
					...(full ? { description: "Weekdays" } : undefined),
				}),
			])
		return h.run(
			Effect.gen(function* () {
				yield* stack.deploy(program(true))
				expect(h.documents.size).toBe(5)
				h.calls.length = 0
				yield* stack.deploy(program(true))
				expect(writes(h)).toEqual([])
				yield* stack.deploy(program(false))
				expect(Arr.map(writes(h), (call) => call.method)).toEqual(Arr.replicate("PATCH", 5))
				const stored = (path: string) =>
					Arr.findFirst([...h.documents], ([key]) => Str.startsWith(path)(key)).pipe(
						Option.map(([, document]) => document),
						Option.getOrThrow,
					)
				expect(stored("/v2/attribute_mappings").enabled).toBe(true)
				expect(stored("/v2/alerts/escalation_chains").repeat_count).toBe(0)
				expect(stored("/v2/ingest_rules").enabled).toBe(true)
				expect(stored("/v2/alerts/maintenance_windows").reason).toBeNull()
				expect(stored("/v2/alerts/oncall_schedules").description).toBeNull()
				yield* stack.destroy()
				expect(h.documents.size).toBe(0)
			}),
		)
	})

	it.live("keeps what an adopted object has and the props leave out", () => {
		const h = makeHarness()
		const stack = h.stack("undeclared")
		const slo = h.insert("/v2/slos", { name: "Checkout" })
		const target = h.insert("/v2/scrape_targets", { name: "Node", target_type: "prometheus" })
		const chat = h.insert("/v2/alerts/destinations", {
			name: "Chat",
			type: "chat",
			chat_workspace_id: "chatw_1",
		})
		const sloProps = {
			name: "Checkout",
			service_name: "checkout",
			sli: { type: "availability" as const },
			target_percent: 99,
			alerting: { enabled: true },
		}
		return h.run(
			Effect.gen(function* () {
				yield* stack.deploy(
					Effect.all([
						Slo("slo", { ...sloProps, sloId: slo.id }),
						ScrapeTarget("node", { name: "Nodes", scrapeTargetId: target.id }),
					]),
				)
				expect(h.documents.get(`/v2/slos/${slo.id}`)?.alerting).toEqual({ enabled: true })
				// Without the ID it stays the same managed target.
				const { node } = yield* stack.deploy(
					Effect.all({ slo: Slo("slo", sloProps), node: ScrapeTarget("node", { name: "Nodes" }) }),
				)
				expect(node.scrapeTargetId).toBe(target.id)
				const planetscale = h.insert("/v2/scrape_targets", { name: "DB", target_type: "planetscale" })
				const untyped = yield* Effect.exit(
					h
						.stack("planetscale")
						.deploy(ScrapeTarget("db", { name: "Renamed", scrapeTargetId: planetscale.id })),
				)
				expect(Exit.isFailure(untyped)).toBe(true)
				expect(h.documents.get(`/v2/scrape_targets/${planetscale.id}`)?.name).toBe("DB")
				const adopted = yield* h.stack("chat").deploy(
					AlertDestination("chat", {
						destinationId: chat.id,
						type: "chat",
						name: "Ops",
						workspace_id: "chatw_1",
						channel_id: "C1",
					}),
				)
				expect(adopted).toMatchObject({ destinationId: chat.id, name: "Ops" })
				// The API answers with the public ID, so a raw UUID cannot be matched to it.
				for (const workspace of ["chatw_2", "4f9d1a7e-0c1b-4a57-9a43-2f1f9ad0c111"]) {
					const refused = h.stack(`chat-${workspace}`)
					const moved = yield* Effect.exit(
						refused.deploy(
							AlertDestination("chat", {
								destinationId: chat.id,
								type: "chat",
								name: "Chat",
								workspace_id: workspace,
								channel_id: "C1",
							}),
						),
					)
					expect(Exit.isFailure(moved)).toBe(true)
					// Destroying the stack that failed to adopt it leaves it alone.
					yield* refused.destroy()
					expect(h.documents.has(`/v2/alerts/destinations/${chat.id}`)).toBe(true)
				}
			}),
		)
	})

	it.live("adopts existing objects by ID and never replaces them", () => {
		const h = makeHarness()
		const stack = h.stack("adoption")
		const monitor = h.insert("/v2/uptime_monitors", {
			name: "Site",
			kind: "http",
			config: { type: "http", url: "https://example.com" },
			interval_seconds: 60,
			failures_to_down: 2,
			service_name: null,
			destination_ids: [],
			heartbeat_url: null,
			alert_rule_id: null,
		})
		const hook = h.insert("/v2/alerts/destinations", { name: "Hook", type: "webhook" })
		const source = h.insert("/v2/sources", { name: "Checkout", platform: "nodejs" })
		const program = (kind: "http" | "tcp", type: "webhook" | "discord", platform: "nodejs" | "go") => ({
			monitor: UptimeMonitor("site", {
				monitorId: monitor.id,
				name: "Website",
				config: { type: kind, url: "https://example.com" },
			}),
			hook:
				type === "webhook"
					? AlertDestination("hook", {
							destinationId: hook.id,
							type,
							name: "Ops",
							url: "https://x.dev",
						})
					: AlertDestination("hook", {
							destinationId: hook.id,
							type,
							name: "Ops",
							webhook_url: "https://x.dev",
						}),
			source: Source("checkout", { sourceId: source.id, name: "Shop", platform }),
		})
		return h.run(
			Effect.gen(function* () {
				const adopted = yield* stack.deploy(Effect.all(program("http", "webhook", "nodejs")))
				expect(adopted.monitor.monitorId).toBe(monitor.id)
				expect(adopted.hook.destinationId).toBe(hook.id)
				expect(adopted.source).toMatchObject({ sourceId: source.id, secret: null })
				expect(h.documents.get(`/v2/uptime_monitors/${monitor.id}`)?.name).toBe("Website")
				expect(
					Exit.isFailure(
						yield* Effect.exit(stack.deploy(Effect.all(program("tcp", "discord", "go")))),
					),
				).toBe(true)
				expect(Arr.map(writes(h), (call) => call.method)).toEqual(["PATCH", "PATCH", "PATCH"])
				expect(h.documents.size).toBe(3)
			}),
		)
	})

	it.live("accepts a raw UUID as the ID to adopt, deploy after deploy", () => {
		const h = makeHarness()
		const stack = h.stack("uuid")
		const { id } = h.insert("/v2/dashboards", { name: "Health" })
		const document = h.documents.get(`/v2/dashboards/${id}`)
		if (document) h.documents.set("/v2/dashboards/0b9c1f0e-uuid", document)
		return h.run(
			Effect.gen(function* () {
				const deploy = (description: string) =>
					stack.deploy(
						Dashboard("health", { dashboardId: "0b9c1f0e-uuid", name: "Health", description }),
					)
				expect((yield* deploy("one")).dashboardId).toBe(id)
				expect((yield* deploy("two")).dashboardId).toBe(id)
			}),
		)
	})

	it.live("moves an alert rule from a threshold per severity to one, clearing what was removed", () => {
		const h = makeHarness()
		const stack = h.stack("tiers")
		const rest = {
			name: "Checkout errors",
			signal_type: "error_rate" as const,
			comparator: "gt" as const,
			window_minutes: 5,
		}
		return h.run(
			Effect.gen(function* () {
				yield* stack.deploy(
					AlertRule("errors", {
						...rest,
						environments: ["production"],
						thresholds: [
							{ severity: "warning", value: 0.02, destination_ids: [] },
							{
								severity: "critical",
								value: 0.05,
								destination_ids: [],
								escalation_chain_id: "esc_1",
							},
						],
					}),
				)
				yield* stack.deploy(
					AlertRule("errors", {
						...rest,
						severity: "critical",
						threshold: 0.05,
						destination_ids: ["dest_1"],
					}),
				)
				expect(
					Arr.findLast(h.calls, (call) => call.method === "PATCH").pipe(Option.getOrThrow).body,
				).toMatchObject({
					environments: [],
					thresholds: [
						{
							severity: "critical",
							value: 0.05,
							upper: null,
							destination_ids: ["dest_1"],
							escalation_chain_id: null,
						},
					],
				})
			}),
		)
	})
})
