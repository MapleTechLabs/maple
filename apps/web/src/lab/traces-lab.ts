import { OrgId } from "@maple/domain"
import { Array as Arr, Effect, Option, Record as Rec, Result, Schema, String as Str } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import type { PageContext } from "../page/contract"
import { CompleteReloadSpin, WaitDurationDebounce, WaitSpanSearchDebounce } from "../page/traces/list/command"
import { AutocompleteLookup } from "../page/kit/autocomplete-lookups"
import type { Search } from "../page/traces/list/derive"
import { Message as TracesMessage } from "../page/traces/list/message"
import { Model as TracesModel, type TraceRow, type TracesFacets } from "../page/traces/list/model"
import * as TracesUpdate from "../page/traces/list/update"
import { view as tracesView } from "../page/traces/list/view"
import type { Resources } from "../platform/resources"
import { TracesSearch } from "../route/search"
import { keepLocal } from "./local-commands"

// `/lab/traces`: the traces list over fixtures. The span name search, the rail and the chips all
// work: a navigation re-reads the fixtures through the page's own request. `?q=` starts a search.

export const Flags = Schema.Struct({ q: Schema.String })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	q: new URLSearchParams(window.location.search).get("q") ?? "",
}))

export const Model = Schema.Struct({ traces: TracesModel })
export type Model = typeof Model.Type

export const Message = defineMessageUnion({ GotTracesMessage: { message: TracesMessage } })
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>
type TracesCommand = Command.Command<TracesMessage, never, Resources>

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab"),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const WINDOW = { startTime: "2026-11-30 00:00:00", endTime: "2026-11-30 12:00:00" }
const NOW = 1_796_040_000_000 // 2026-11-30 12:00 UTC

const ROOTS = [
	["POST /api/checkout", "storefront", 412, 38, 200, false],
	["GET /api/cart", "storefront", 48, 9, 200, false],
	["checkout.process_payment", "payments", 1240, 22, null, true],
	["GET /api/products/:id", "catalog", 31, 6, 200, false],
	["POST /api/checkout/confirm", "storefront", 655, 41, 500, true],
	["inventory.reserve", "inventory", 87, 12, null, false],
	["GET /health", "storefront", 2, 1, 200, false],
	["email.send_receipt", "notifications", 310, 5, null, false],
	["GET /api/search", "catalog", 122, 14, 200, false],
	["checkout.apply_coupon", "payments", 64, 7, null, false],
	["POST /api/auth/session", "auth", 95, 11, 201, false],
	["GET /api/orders", "orders", 143, 18, 200, false],
] as const

const ROWS: ReadonlyArray<TraceRow> = Arr.map(
	ROOTS,
	([name, service, durationMs, spanCount, status, hasError], i) => ({
		traceId: `${Str.padStart(4, "0")(String(i + 1))}a7c3e9f1b2d4c6e8a0f1b3d5c7e9a1b3`,
		spanId: `${Str.padStart(4, "0")(String(i + 1))}e9f1b2d4c6e8`,
		isRootSpan: true,
		startTime: `2026-11-30 11:${Str.padStart(2, "0")(String(58 - i * 4))}:12`,
		durationMs,
		spanCount,
		services: [service],
		rootSpanName: name,
		rootName: name,
		rootKind: Str.startsWith("GET")(name) || Str.startsWith("POST")(name) ? "Server" : "Internal",
		rootAttributes: {},
		httpStatusCode: status,
		hasError,
	}),
)

const FACETS: TracesFacets = {
	services: Arr.map(Arr.dedupe(Arr.map(ROWS, (row) => row.services[0] ?? "")), (name) => ({
		name,
		count: 12,
	})),
	spanNames: Arr.map(ROWS, (row) => ({ name: row.rootSpanName, count: 4 })),
	httpMethods: [
		{ name: "GET", count: 30 },
		{ name: "POST", count: 14 },
	],
	httpStatusCodes: [
		{ name: "200", count: 38 },
		{ name: "500", count: 3 },
	],
	deploymentEnvs: [{ name: "production", count: 48 }],
	namespaces: [],
	errorCount: 2,
	durationStats: { minDurationMs: 2, maxDurationMs: 1240, p50DurationMs: 95, p95DurationMs: 655 },
}

/** A value list filter: none set matches every row. */
const included = (values: ReadonlyArray<string> | undefined, value: string | null): boolean =>
	values === undefined || values.length === 0 || (value !== null && values.includes(value))

const excluded = (values: ReadonlyArray<string> | undefined, value: string | null): boolean =>
	value !== null && values !== undefined && values.includes(value)

const methodOf = (row: TraceRow): string | null =>
	Arr.findFirst(["GET", "POST"], (method) => Str.startsWith(`${method} `)(row.rootSpanName)).pipe(
		Option.getOrNull,
	)

const spanNameMatches = (search: Search, row: TraceRow): boolean => {
	const names = search.spanNames ?? []
	return (
		names.length === 0 ||
		Arr.some(names, (name) =>
			search.spanNameMatchMode === "contains"
				? Str.includes(Str.toLowerCase(name))(Str.toLowerCase(row.rootSpanName))
				: row.rootSpanName === name,
		)
	)
}

/** The fixture rows the API would answer the search with: the rail's filters, both polarities. */
const matching = (search: Search): ReadonlyArray<TraceRow> =>
	Arr.filter(ROWS, (row) => {
		const service = row.services[0] ?? null
		const status = row.httpStatusCode === null ? null : String(row.httpStatusCode)
		return (
			spanNameMatches(search, row) &&
			!excluded(search.excludedSpanNames, row.rootSpanName) &&
			included(search.services, service) &&
			!excluded(search.excludedServices, service) &&
			included(search.httpMethods, methodOf(row)) &&
			!excluded(search.excludedHttpMethods, methodOf(row)) &&
			included(search.httpStatusCodes, status) &&
			!excluded(search.excludedHttpStatusCodes, status) &&
			included(search.deploymentEnvs, "production") &&
			!excluded(search.excludedDeploymentEnvs, "production") &&
			(search.hasError !== true || row.hasError) &&
			(search.minDurationMs === undefined || row.durationMs >= search.minDurationMs) &&
			(search.maxDurationMs === undefined || row.durationMs <= search.maxDurationMs)
		)
	})

/** Attribute keys the advanced filter suggests; its values come from the facets. */
const lookupKeysOf = (lookup: AutocompleteLookup): Array<string> => {
	switch (lookup) {
		case "spanAttributeKeys":
			return ["http.route", "http.request.method", "user.id", "checkout.cart_id"]
		case "resourceAttributeKeys":
			return ["service.version", "deployment.environment.name"]
		default:
			return []
	}
}

const decodeLookupArgs = Schema.decodeUnknownOption(
	Schema.Struct({ key: Schema.String, lookup: AutocompleteLookup }),
)

/** Answers the reads a step asked for from the fixtures, as the API would. */
const answer = (model: TracesModel, commands: ReadonlyArray<TracesCommand>): TracesModel =>
	Arr.reduce(commands, model, (current, command) => {
		const step = (message: TracesMessage) => {
			const next = TracesUpdate.update(current, message, context)
			return answer(next.model, next.commands ?? [])
		}
		switch (command.name) {
			case "ResolveTracesWindow":
				return step(
					TracesMessage.CompletedResolveWindow({
						window: WINDOW,
						nowMs: NOW,
						mode: "Load",
						timeZone: "UTC",
					}),
				)
			case "FetchTracesFacets":
				return step(
					TracesMessage.CompletedFetchFacets({
						key: current.facets.key ?? "",
						result: Result.succeed(FACETS),
					}),
				)
			case "FetchTracesFirstPage": {
				const rows = matching(current.search)
				return step(
					TracesMessage.CompletedFetchFirstPage({
						key: current.firstPage.key ?? "",
						result: Result.succeed({ rows, scannedCount: rows.length, hiddenCount: 0 }),
					}),
				)
			}
			case "LoadTracesSignalPresence":
				return step(
					TracesMessage.CompletedLoadSignalPresence({
						result: Result.succeed({ traces: { status: "present", lastSeenMs: NOW } }),
					}),
				)
			case "FetchTracesAdvancedLookup":
				return Option.match(decodeLookupArgs(command.args), {
					onNone: () => current,
					onSome: ({ key, lookup }) =>
						step(
							TracesMessage.CompletedAdvancedLookup({
								key,
								lookup,
								result: Result.succeed({ keys: lookupKeysOf(lookup) }),
							}),
						),
				})
			default:
				return current
		}
	})

/** The kit's own commands, the page's debounces and its reload spin; every API read is answered above. */
const local = (commands: ReadonlyArray<TracesCommand> | undefined) => [
	...keepLocal(commands),
	...Arr.filter(
		commands ?? [],
		(command) =>
			command.name === WaitSpanSearchDebounce.name ||
			command.name === WaitDurationDebounce.name ||
			command.name === CompleteReloadSpin.name,
	),
]

const lift = (commands: ReadonlyArray<TracesCommand>) =>
	Command.mapMessages(commands, (message) => Message.GotTracesMessage({ message }))

const decodeSearch = Schema.decodeUnknownOption(TracesSearch)

/** The search a page navigation lands on, read off its URL. */
const searchOfUrl = (url: string): Search => {
	const params = new URL(url, "https://lab.local").searchParams
	const record = Rec.fromEntries(
		Arr.map([...new Set(params.keys())], (key) => {
			const values = params.getAll(key)
			return [key, values.length > 1 ? values : (values[0] ?? "")] as const
		}),
	)
	return Option.getOrElse(decodeSearch(record), (): Search => ({}))
}

export const init = (flags: Flags): Return => {
	const search: Search = flags.q === "" ? {} : { spanNames: [flags.q], spanNameMatchMode: "contains" }
	const entered = TracesUpdate.init({ search }, context)
	return {
		model: { traces: answer(entered.model, entered.commands ?? []) },
		commands: lift(local(entered.commands)),
	}
}

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotTracesMessage: ({ message: child }) => {
			const step = TracesUpdate.update(model.traces, child, context)
			const out = step.outMessage
			if (out?._tag !== "RequestedNavigation")
				return {
					model: { traces: answer(step.model, step.commands ?? []) },
					commands: lift(local(step.commands)),
				}
			const moved = TracesUpdate.routeChanged(step.model, { search: searchOfUrl(out.url) }, context)
			return {
				model: { traces: answer(moved.model, moved.commands ?? []) },
				commands: lift([...local(step.commands), ...local(moved.commands)]),
			}
		},
	})

export const breadcrumbs = [{ label: "Lab", href: "/lab" }, { label: "Traces" }] as const

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "lab-traces",
		model: model.traces,
		view: tracesView,
		viewInputs: { context },
		toParentMessage: (message: TracesMessage) => Message.GotTracesMessage({ message }),
	})
