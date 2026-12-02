/** The infra overview's fixture readings and states, shared by its baselines, parity, stories and lab. */
import type { InfraSurfaceLiteral } from "@maple/domain/http"
import { Record as Rec } from "effect"
import { type IntegrationFlags, NO_INTEGRATIONS_CONNECTED } from "../../../../data/infra-surfaces"
import type { InfraSearch } from "../../../../route/search"
import { type Answer, FAILURE } from "../kit/k8s-fixture-data"
import type { Finding, SourceId, SourceReading, SourceSummary } from "./sources"

export { INGEST_KEY, NOW, orgId, WINDOW } from "../hosts-list/fixture-data"

export type OverviewSearch = typeof InfraSearch.Type

/** Cloudflare connected, every other integration answered as not: the presence probe decides the rest. */
export const CLOUDFLARE_ONLY: IntegrationFlags = { ...NO_INTEGRATIONS_CONNECTED, cloudflare: true }

/** The shell's integration statuses, all answered. */
export const settledInfra = (integrations: IntegrationFlags = CLOUDFLARE_ONLY) => ({
	presence: null,
	isPresenceFailed: false,
	integrations,
	remembered: undefined,
})

const finding = (
	source: SourceId,
	tone: Finding["tone"],
	title: string,
	detail: string,
	target: Finding["target"],
	subject?: string,
): Finding => {
	const base: Finding = { key: `${source}-${title}`, source, tone, title, detail, target }
	return subject === undefined ? base : { ...base, subject }
}

const summary = (fields: Partial<SourceSummary> & Pick<SourceSummary, "resources">): SourceSummary => ({
	segments: [],
	headline: "All clear",
	headlineTone: "neutral",
	findings: [],
	...fields,
})

export const READINGS = {
	hosts: {
		summary: summary({
			resources: "6 hosts",
			segments: [
				{ key: "ok", count: 4 },
				{ key: "elevated", count: 1 },
				{ key: "saturated", count: 1 },
			],
			headline: "1 saturated",
			headlineTone: "crit",
			findings: [
				finding(
					"hosts",
					"crit",
					"web-1 at 97% CPU",
					"Peak 99% over the window",
					{ kind: "host", hostName: "web-1" },
					"web-1",
				),
				finding("hosts", "warn", "1 host elevated", "Above 70% CPU or memory", {
					kind: "hosts",
					scope: "elevated",
				}),
			],
		}),
	},
	containers: {
		summary: summary({
			resources: "12 containers",
			segments: [
				{ key: "ok", count: 11 },
				{ key: "idle", count: 1 },
			],
		}),
	},
	kubernetes: {
		summary: summary({
			resources: "40 pods",
			segments: [
				{ key: "ok", count: 30 },
				{ key: "elevated", count: 4 },
				{ key: "unbounded", count: 6 },
			],
			headline: "4 elevated",
			headlineTone: "warn",
			findings: [
				finding("kubernetes", "warn", "4 pods elevated", "Above 70% of their limit", {
					kind: "pods",
					scope: "elevated",
				}),
			],
		}),
	},
	cloudflare: {
		summary: summary({
			resources: "3 zones",
			segments: [{ key: "ok", count: 3 }],
			findings: [
				finding(
					"cloudflare",
					"stale",
					"shop.example.com went quiet",
					"No requests in the last 30 minutes",
					{
						kind: "zone",
						zoneName: "shop.example.com",
					},
				),
			],
		}),
	},
} satisfies Partial<Record<SourceId, SourceReading>>

const ALL_CLEAR = {
	hosts: { summary: summary({ resources: "6 hosts", segments: [{ key: "ok", count: 6 }] }) },
	containers: READINGS.containers,
	kubernetes: { summary: summary({ resources: "40 pods", segments: [{ key: "ok", count: 40 }] }) },
	cloudflare: { summary: summary({ resources: "3 zones", segments: [{ key: "ok", count: 3 }] }) },
} satisfies Partial<Record<SourceId, SourceReading>>

/** The probe finds hosts, containers and a cluster; Cloudflare is a connected integration. */
export const PRESENT: ReadonlyArray<InfraSurfaceLiteral> = ["hosts", "containers", "k8sPods"]

export type OverviewAnswers = Readonly<{
	search?: OverviewSearch | undefined
	/** `undefined` is still loading. */
	presence?: Answer<ReadonlyArray<InfraSurfaceLiteral>> | undefined
	sources?: Readonly<Partial<Record<SourceId, Answer<SourceReading>>>> | undefined
	isInstallOpen?: boolean | undefined
	/** The shell's integration statuses; Cloudflare alone connected by default. */
	integrations?: IntegrationFlags | undefined
}>

const ok = <A>(value: A) => ({ ok: value })
const okAll = (
	readings: Readonly<Partial<Record<SourceId, SourceReading>>>,
): Readonly<Partial<Record<SourceId, Answer<SourceReading>>>> => Rec.map(readings, ok)

const LOADED = { presence: ok(PRESENT), sources: okAll(READINGS) } satisfies OverviewAnswers

/** Every state the Foldkit view branched on. */
export const OVERVIEW_STATES: ReadonlyArray<readonly [string, OverviewAnswers]> = [
	["pending", {}],
	["loading", { presence: ok(PRESENT) }],
	["loaded", LOADED],
	["partly-loaded", { presence: ok(PRESENT), sources: { hosts: ok(READINGS.hosts) } }],
	["all-clear", { presence: ok(PRESENT), sources: okAll(ALL_CLEAR) }],
	["one-failed", { ...LOADED, sources: { ...LOADED.sources, hosts: { failed: FAILURE } } }],
	["unreadable", { ...LOADED, sources: { ...LOADED.sources, cloudflare: ok({ summary: null }) } }],
	[
		"shared-failure",
		{
			presence: ok(PRESENT),
			sources: {
				hosts: { failed: FAILURE },
				containers: { failed: FAILURE },
				kubernetes: { failed: FAILURE },
				cloudflare: { failed: FAILURE },
			},
		},
	],
	["nothing-reporting", { presence: ok([]), integrations: NO_INTEGRATIONS_CONNECTED }],
	["presence-failed", { presence: { failed: FAILURE } }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" } },
	],
	["install-open", { ...LOADED, isInstallOpen: true }],
]
