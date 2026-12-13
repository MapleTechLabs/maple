/**
 * A law over the shape proxy end to end: a real `Request` through `ElectricSyncRouter` and the real
 * `ElectricClient`, whose upstream `HttpClient` records the URL it would fetch. For every caller
 * (org, role) and query string, including attempts to widen the shape (another org's id, a client
 * `where`, `table`, `columns`, `params[n]` or `secret`, an unknown shape, a scope that is missing or
 * out of bounds), the proxy either rejects the request without calling Electric or forwards exactly
 * the pinned shape: the shape's table, `"org_id" = $1` bound to the caller's org (and the scope as
 * `$2` for a scoped shape), the pinned projection, the deploy's secret, and only the client's cursor
 * parameters.
 *
 * The model is an allow-list written from docs/electric-sync.md (the shapes table and "forwards ONLY
 * offset/handle/live/cursor") and the whitelist's stated projections; it reads none of the proxy.
 *
 * Limits: the session resolver is replaced by a fixed tenant (it has its own tests), so the
 * `x-maple-org-id` header is not exercised; Electric always answers 200; first occurrence wins for a
 * repeated parameter, as `URLSearchParams.get` reads it.
 */
import { Arbitrary, Array as Arr, Effect, Layer, Option, Order, Redacted, String as Str } from "effect"
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { Gen, Oracle } from "@maple/oracle"
import * as Policy from "@maple/domain/policy"
import { ElectricClient } from "../electric/ElectricClient"
import { fixedTenantLayer, syncConfigLayer, syncRequest } from "../test-support"
import { ElectricSyncRouter } from "./shape.http"

// ---- the allow-list, from docs/electric-sync.md ----

interface Allowed {
	readonly table: string
	readonly scope?: string
	readonly columns?: ReadonlyArray<string>
}

const API_KEY_COLUMNS = [
	"id",
	"org_id",
	"name",
	"description",
	"key_prefix",
	"revoked",
	"revoked_at",
	"last_used_at",
	"expires_at",
	"scopes",
	"kind",
	"created_at",
	"created_by",
	"created_by_email",
]
const DESTINATION_COLUMNS = [
	"id",
	"org_id",
	"name",
	"type",
	"enabled",
	"config_json",
	"last_tested_at",
	"last_test_error",
	"disabled_at",
	"disabled_reason",
	"created_at",
	"updated_at",
]
const INVESTIGATION_COLUMNS = [
	"id",
	"org_id",
	"status",
	"seeded_by",
	"subject_json",
	"snapshot_json",
	"report_json",
	"progress_json",
	"severity",
	"confidence",
	"model",
	"input_tokens",
	"output_tokens",
	"error",
	"created_by",
	"created_at",
	"started_at",
	"diagnosed_at",
	"updated_at",
]

const ALLOWED = new Map<string, Allowed>([
	["dashboards", { table: "dashboards" }],
	["alert_rules", { table: "alert_rules" }],
	["alert_rule_states", { table: "alert_rule_states" }],
	["alert_incidents", { table: "alert_incidents" }],
	["alert_destinations_v2", { table: "alert_destinations", columns: DESTINATION_COLUMNS }],
	["api_keys", { table: "api_keys", columns: API_KEY_COLUMNS }],
	["investigation_v2", { table: "investigations", scope: "id", columns: INVESTIGATION_COLUMNS }],
])
const allowedShape = (name: string): Allowed | undefined => ALLOWED.get(name)

/** Columns that must never leave the server, whatever the projection. */
const SECRET_COLUMN = /^(secret_|key_hash$|metadata_json$)/

const PASSTHROUGH = ["offset", "handle", "live", "cursor", "expired_handle", "cache-buster"]

/** Every shape needs Read telemetry; a namespace-scoped role and an empty custom role lack it. */
const ROLES = ["org:admin", "org:member", "org:analyst", "custom:none", "custom:scoped"] as const
type Role = (typeof ROLES)[number]
const mayRead = (role: Role) => role !== "custom:none" && role !== "custom:scoped"

// ---- histories ----

const SHAPES = [
	...ALLOWED.keys(),
	"users",
	"investigations",
	"alert_destinations",
	"toString",
	"__proto__",
	"",
	"DASHBOARDS",
] as const
const SCOPES = ["inv_1", "", "x' OR '1'='1", "a&shape=api_keys", Str.repeat(128)("s"), Str.repeat(129)("s")]
const HOSTILE_KEYS = [
	"table",
	"where",
	"columns",
	"params[1]",
	"params[2]",
	"secret",
	"org_id",
	"replica",
	"shape",
	"scope",
	...PASSTHROUGH,
] as const
const VALUES = [
	"org_beta",
	"true",
	"*",
	"key_hash,secret_url",
	"\"org_id\" = 'org_beta'",
	"-1",
	"h1",
	"",
	"leak",
]

interface History {
	readonly org: "org_alpha" | "org_beta"
	readonly role: Role
	readonly secret: string | null
	readonly shape: string | null
	readonly scope: string | null
	readonly extras: ReadonlyArray<readonly [string, string]>
	readonly extrasFirst: boolean
}

const arbitrary: Arbitrary.Arbitrary<History> = Arbitrary.all({
	org: Gen.pick(["org_alpha", "org_beta"] as const),
	role: Gen.pick(ROLES),
	secret: Gen.option(Gen.pick(["electric_secret"])),
	// The one scoped shape and a valid scope drawn often, so scoped requests reach Electric.
	shape: Gen.weighted(
		{ weight: 1, arbitrary: Arbitrary.Constant(null) },
		{ weight: 2, arbitrary: Arbitrary.Constant("investigation_v2") },
		{ weight: 4, arbitrary: Gen.pick(SHAPES) },
	),
	scope: Gen.option(Gen.oneOf(Arbitrary.Constant("inv_1"), Gen.pick(SCOPES))),
	extras: Gen.array(Arbitrary.all([Gen.pick(HOSTILE_KEYS), Gen.pick(VALUES)]), { maxLength: 6 }),
	extrasFirst: Gen.boolean,
})

// ---- plan ----

interface Plan {
	readonly org: string
	readonly role: Role
	readonly secret: string | null
	/** The client's query, in order. */
	readonly query: ReadonlyArray<readonly [string, string]>
}

const resolve = (h: History): Plan => {
	const own: ReadonlyArray<readonly [string, string]> = [
		...(h.shape === null ? [] : [["shape", h.shape] as const]),
		...(h.scope === null ? [] : [["scope", h.scope] as const]),
	]
	return {
		org: h.org,
		role: h.role,
		secret: h.secret,
		query: h.extrasFirst ? [...h.extras, ...own] : [...own, ...h.extras],
	}
}

/** What reached Electric, as its sorted query entries (a repeated key shows twice), or nothing. */
interface Outcome {
	readonly status: number
	readonly upstream: ReadonlyArray<readonly [string, string]> | null
}

const byEntry = Order.mapInput(
	Order.Tuple([Order.String, Order.String]),
	(e: readonly [string, string]) => [e[0], e[1]] as const,
)

// ---- model ----

const model = (plan: Plan): Outcome => {
	const first = (key: string) =>
		Option.getOrNull(
			Option.map(
				Arr.findFirst(plan.query, ([k]) => k === key),
				([, v]) => v,
			),
		)
	const rejected = (status: number): Outcome => ({ status, upstream: null })
	const name = first("shape")
	const shape = name === null ? undefined : allowedShape(name)
	if (shape === undefined) return rejected(400)
	const scope = shape.scope === undefined ? null : first("scope")
	if (shape.scope !== undefined && (scope === null || scope.length < 1 || scope.length > 128))
		return rejected(400)
	if (!mayRead(plan.role)) return rejected(403)
	const where = [`"org_id" = $1`, ...(shape.scope === undefined ? [] : [`"${shape.scope}" = $2`])]
	const upstream: Array<readonly [string, string]> = [
		["table", shape.table],
		["where", Arr.join(where, " AND ")],
		["params[1]", plan.org],
		...(scope === null ? [] : [["params[2]", scope] as const]),
		...(shape.columns === undefined ? [] : [["columns", Arr.join(shape.columns, ",")] as const]),
		...(plan.secret === null ? [] : [["secret", plan.secret] as const]),
		...Arr.flatMap(PASSTHROUGH, (key) => {
			const value = first(key)
			return value === null ? [] : [[key, value] as const]
		}),
	]
	return { status: 200, upstream: Arr.sort(upstream, byEntry) }
}

// ---- the proxy ----

const grantsOf = (role: Role): Policy.Grants =>
	role === "custom:none"
		? Policy.grantsOf(["org:custom"], [])
		: role === "custom:scoped"
			? Policy.grantsOf(["org:custom"], ["telemetry:read_scoped"])
			: Policy.grantsOf([role])

const run = (plan: Plan) =>
	Effect.gen(function* () {
		const fetched: Array<string> = []
		const upstreamClient = HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
			Effect.sync(() => {
				fetched.push(request.url)
				return HttpClientResponse.fromWeb(
					request,
					new Response("[]", { status: 200, headers: { "content-type": "application/json" } }),
				)
			}),
		)
		const routes = ElectricSyncRouter.pipe(
			Layer.provide(
				ElectricClient.layer.pipe(
					Layer.provide(
						Layer.merge(
							syncConfigLayer({
								ELECTRIC_SECRET: Option.map(Option.fromNullishOr(plan.secret), Redacted.make),
							}),
							Layer.succeed(HttpClient.HttpClient, upstreamClient),
						),
					),
				),
			),
			Layer.provide(fixedTenantLayer(plan.org, grantsOf(plan.role))),
		)
		const { status } = yield* syncRequest(
			routes,
			`/api/sync/shape?${new URLSearchParams(Arr.map(plan.query, ([k, v]) => [k, v]))}`,
		)
		const outcome: Outcome = {
			status,
			upstream: Option.getOrNull(
				Option.map(Arr.head(fetched), (url) =>
					Arr.sort([...new URL(url).searchParams.entries()], byEntry),
				),
			),
		}
		return { outcome, calls: fetched.length }
	})

/** The pinned predicate and binding the calibrations plant faults into. */
const withEntry = (outcome: Outcome, key: string, update: (value: string) => string): Outcome => ({
	...outcome,
	upstream:
		outcome.upstream === null
			? null
			: Arr.map(outcome.upstream, ([k, v]) =>
					k === key ? ([k, update(v)] as const) : ([k, v] as const),
				),
})

const check = (_plan: Plan, observed: { outcome: Outcome; calls: number }, expected: Outcome) =>
	Oracle.first(
		Oracle.differs("calls", observed.calls, expected.upstream === null ? 0 : 1),
		Oracle.differs("secret columns", secretColumns(observed.outcome), []),
		Oracle.differs("outcome", observed.outcome, expected),
	)

const secretColumns = (outcome: Outcome) =>
	Arr.filter(
		Arr.flatMap(outcome.upstream ?? [], ([k, v]) => (k === "columns" ? Str.split(",")(v) : [])),
		(column) => SECRET_COLUMN.test(column),
	)

// ---- constructed histories ----

const base: History = {
	org: "org_alpha",
	role: "org:member",
	secret: null,
	shape: "dashboards",
	scope: null,
	extras: [["offset", "-1"]],
	extrasFirst: false,
}

Oracle.test(
	Oracle.law({
		id: "electric-shape-authorization",
		statement:
			"For every caller org and role and every shape request, the proxy either rejects it (400 unknown shape or bad scope, 403 without Read telemetry) without calling Electric, or forwards exactly the allow-listed shape: its table, \"org_id\" = $1 bound to the caller's org (plus the scope as $2 on a scoped shape), its pinned columns, the deploy's secret and only the client's cursor parameters; a client-supplied table, where, columns, params, secret or other org never reaches Electric.",
		authority:
			'docs/electric-sync.md ("Shapes (server-pinned whitelist)", "pins: table + \\"org_id\\" = $1 (+ $2 scope), params[1]=orgId, secret", "forwards ONLY offset/handle/live/cursor"); electric-shapes.ts SubscriptionDefinition (permission, scope, columns must drop secrets); shape.http.ts JSDoc.',
		limits: "Fixed tenant (resolver not exercised); Electric answers 200; first occurrence of a repeated parameter wins.",
		owns: [
			"apps/electric-sync/src/routes/shape.http.ts#ElectricSyncRouter",
			"apps/electric-sync/src/electric/ElectricClient.ts#buildUpstreamSyncUrl",
			"apps/electric-sync/src/shapes/request.ts#decodeSyncRequest",
		],
		histories: {
			arbitrary,
			runs: 200,
			states: [
				"forwarded",
				"forwarded scoped",
				"unknown shape",
				"bad scope",
				"no read permission",
				"widening attempt forwarded pinned",
			],
			constructed: [
				{ name: "a plain org-wide shape", history: base },
				{
					name: "every widening parameter on a column-restricted shape",
					history: {
						...base,
						shape: "api_keys",
						secret: "electric_secret",
						extras: [
							["table", "users"],
							["where", "true"],
							["columns", "key_hash,secret_url"],
							["params[1]", "org_beta"],
							["params[2]", "org_beta"],
							["secret", "leak"],
							["org_id", "org_beta"],
							["live", "true"],
							["cursor", "c1"],
						],
					},
				},
				{
					name: "a scoped shape with an injected scope value",
					history: { ...base, shape: "investigation_v2", scope: "x' OR '1'='1" },
				},
				{ name: "a scoped shape without its scope", history: { ...base, shape: "investigation_v2" } },
				{
					name: "a scope one character too long",
					history: { ...base, shape: "investigation_v2", scope: Str.repeat(129)("s") },
				},
				{
					name: "a table name in place of a shape",
					history: { ...base, shape: "alert_destinations" },
				},
				{
					name: "a prototype key as the shape",
					history: { ...base, shape: "__proto__" },
				},
				{
					name: "a second shape parameter ahead of the first",
					history: { ...base, extras: [["shape", "api_keys"]], extrasFirst: true },
				},
				{ name: "a namespace-scoped role", history: { ...base, role: "custom:scoped" } },
				{ name: "a custom role with no permissions", history: { ...base, role: "custom:none" } },
			],
		},
		resolve,
		model,
		run,
		check,
		reached: (plan, _observed, expected) => {
			const keys = Arr.map(plan.query, ([k]) => k)
			const name = Option.getOrNull(
				Option.map(
					Arr.findFirst(plan.query, ([k]) => k === "shape"),
					([, v]) => v,
				),
			)
			const known = name !== null && allowedShape(name) !== undefined
			return [
				...(expected.upstream !== null ? ["forwarded"] : []),
				...(expected.upstream !== null && Arr.some(expected.upstream, ([k]) => k === "params[2]")
					? ["forwarded scoped"]
					: []),
				...(!known ? ["unknown shape"] : []),
				...(known && expected.status === 400 ? ["bad scope"] : []),
				...(expected.status === 403 ? ["no read permission"] : []),
				...(expected.upstream !== null &&
				Arr.some(keys, (k) =>
					["table", "where", "columns", "params[1]", "params[2]", "secret"].includes(k),
				)
					? ["widening attempt forwarded pinned"]
					: []),
			]
		},
		calibrations: [
			{
				name: "a forwarded request missing the org filter",
				history: "every widening parameter on a column-restricted shape",
				corrupt: (observed) => ({
					...observed,
					outcome: withEntry(observed.outcome, "where", () => "true"),
				}),
			},
			{
				name: "the client's org binding forwarded",
				history: "every widening parameter on a column-restricted shape",
				corrupt: (observed) => ({
					...observed,
					outcome: withEntry(observed.outcome, "params[1]", () => "org_beta"),
				}),
			},
			{
				name: "a secret column let back into the projection",
				history: "every widening parameter on a column-restricted shape",
				label: "secret columns",
				corrupt: (observed) => ({
					...observed,
					outcome: withEntry(observed.outcome, "columns", (v) => `${v},key_hash`),
				}),
			},
			{
				name: "a rejected request that still called Electric",
				history: "a scoped shape without its scope",
				label: "calls",
				corrupt: (observed) => ({ ...observed, calls: 1 }),
			},
		],
	}),
)
