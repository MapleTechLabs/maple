/** The share page's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { ShareSearch } from "../../../route/search"

export const SHARE_NOW = toEpochMs("2026-10-01T12:00:00Z")
export const SHARE_TOKEN = "tok_parity"

type ShareError =
	| Readonly<{ _tag: "NotFound" }>
	| Readonly<{ _tag: "SignInRequired" }>
	| Readonly<{ _tag: "WrongOrg" }>
	| Readonly<{ _tag: "Forbidden"; message: string }>
	| Readonly<{ _tag: "RateLimited" }>
	| Readonly<{ _tag: "Unavailable"; message: string }>

const layout = (x: number, y: number, w: number, h: number) => ({ x, y, w, h })

export const SHARE_WIDGETS = [
	{
		id: "total-errors",
		visualization: "stat",
		display: { title: "Total errors", unit: "number" },
		layout: layout(0, 0, 3, 2),
		dataSource: { kind: "route" },
	},
	{
		id: "services",
		visualization: "table",
		display: {
			title: "Services",
			columns: [
				{ field: "serviceName", header: "Service" },
				{ field: "throughput", header: "Throughput", unit: "number" },
			],
		},
		layout: layout(3, 0, 6, 4),
		dataSource: { kind: "route" },
	},
	{
		id: "runbook",
		visualization: "markdown",
		display: { title: "Runbook", markdown: { content: "## On call\n\nPage **#platform** first." } },
		layout: layout(0, 4, 6, 3),
		dataSource: { kind: "static" },
	},
] as const

export const GROUPED_WIDGETS = [
	{ ...SHARE_WIDGETS[0], sectionId: "s1", tabId: "a" },
	{ ...SHARE_WIDGETS[2], sectionId: "s1", tabId: "b" },
	SHARE_WIDGETS[1],
] as const

export const SECTIONS = [
	{
		id: "s1",
		title: "Latency",
		tabs: [
			{ id: "a", title: "Overview" },
			{ id: "b", title: "Breakdown" },
		],
	},
] as const

/** Each widget's answer, by id. */
export const SHARE_STATES_BY_WIDGET = {
	"total-errors": { _tag: "Ready", data: { _tag: "Value", value: 1284 } },
	services: {
		_tag: "Ready",
		data: {
			_tag: "Rows",
			rows: [
				{ serviceName: "checkout", throughput: 120 },
				{ serviceName: "search", throughput: 48 },
			],
		},
	},
} as const

export type ShareCase = Readonly<{
	/** The token has not resolved yet. */
	isPending?: boolean
	/** Absent while the token resolves. */
	error?: ShareError
	scope?: "dashboard" | "widget"
	mode?: "public" | "org"
	grouped?: boolean
	/** Tiles answered (else still loading). */
	answered?: boolean
	failedWidget?: string
	isFramed?: boolean
	embeddable?: boolean
	refreshIntervalSeconds?: number
	/** The viewer's picked group tab, `sectionId:tabId`. */
	sectionTab?: string
	search?: typeof ShareSearch.Type
}>

const READY = { answered: true } as const

export const SHARE_STATES: ReadonlyArray<readonly [string, ShareCase]> = [
	["loading", { isPending: true }],
	["not-found", { error: { _tag: "NotFound" } }],
	["sign-in", { error: { _tag: "SignInRequired" } }],
	["wrong-org", { error: { _tag: "WrongOrg" } }],
	["forbidden", { error: { _tag: "Forbidden", message: "Your role can't read telemetry." } }],
	["rate-limited", { error: { _tag: "RateLimited" } }],
	["unavailable", { error: { _tag: "Unavailable", message: "The warehouse is unavailable." } }],
	["tiles-loading", {}],
	["board", READY],
	["tile-failed", { ...READY, failedWidget: "services" }],
	["grouped", { ...READY, grouped: true }],
	["grouped-tab", { ...READY, grouped: true, sectionTab: "s1:b" }],
	["refresh", { ...READY, refreshIntervalSeconds: 60 }],
	["range", { ...READY, search: { range: "24h" } }],
	["widget", { ...READY, scope: "widget" }],
	["embedded", { ...READY, scope: "widget", isFramed: true, embeddable: true, search: { embed: true } }],
	["embedded-board", { ...READY, isFramed: true, embeddable: true, search: { embed: true } }],
	["not-embeddable", { ...READY, isFramed: true }],
	["themed", { ...READY, search: { theme: "dark" } }],
]
