// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/integrations?integration=<id>` on fixture data for the shell lab: one item per provider in a
 * state its card's parity test draws, the header reading the same status as the card.
 */
import { Component } from "effect/ui"
import { Array as Arr, Layer, Option } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { hubFixtureData } from "../hub-fixtures"
import { ALL_ABSENT, type HubAnswers, type StatusAnswers } from "../hub-states"
import { seededHubPage } from "../hub-fixtures"
import { awsLayer } from "../providers/aws-fixtures"
import { AWS_STATES } from "../providers/aws-states"
import { chatLayer } from "../providers/chat-fixtures"
import { CHAT_STATES } from "../providers/chat-states"
import { cloudflareLayer } from "../providers/cloudflare-fixtures"
import { CLOUDFLARE_STATES } from "../providers/cloudflare-states"
import { fleetLayer } from "../providers/fleet-fixtures"
import { FLEET_STATES } from "../providers/fleet-states"
import { gcpLayer } from "../providers/gcp-fixtures"
import { GCP_STATES } from "../providers/gcp-states"
import { githubLayer } from "../providers/github-fixtures"
import { GITHUB_STATES, GITHUB_STATUSES, type GithubCase } from "../providers/github-states"
import { linearLayer } from "../providers/linear-fixtures"
import { LINEAR_STATES } from "../providers/linear-states"
import { planetscaleLayer } from "../providers/planetscale-fixtures"
import { PLANETSCALE_STATES } from "../providers/planetscale-states"
import { prometheusLayer } from "../providers/prometheus-fixtures"
import { PROMETHEUS_STATES } from "../providers/prometheus-states"
import { railwayLayer } from "../providers/railway-fixtures"
import { RAILWAY_STATES } from "../providers/railway-states"
import { searchConsoleLayer } from "../providers/search-console-fixtures"
import { SEARCH_CONSOLE_STATES } from "../providers/search-console-states"
import { supabaseLayer } from "../providers/supabase-fixtures"
import { SUPABASE_STATES } from "../providers/supabase-states"
import { vercelLayer } from "../providers/vercel-fixtures"
import { VERCEL_STATES } from "../providers/vercel-states"
import { FAILURE } from "./piece-states"

/** A provider's case by name; every field of a case is optional, so a missing name is loading. */
const caseOf = <C extends object>(states: ReadonlyArray<readonly [string, C]>, name: string): Partial<C> =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(states, ([state]) => state === name),
			([, c]): Partial<C> => c,
		),
		(): Partial<C> => ({}),
	)

/** One lab item: the page it opens, the hub's status reads, and the card's own reads and writes. */
export type DetailLabItem = Readonly<{
	integration: string
	statuses: StatusAnswers
	card: Layer.Layer<never>
}>

const withStatus = (statuses: StatusAnswers): StatusAnswers => ({ ...ALL_ABSENT, ...statuses })

const githubStatus = (c: GithubCase): StatusAnswers =>
	c.status === undefined
		? {}
		: { github: c.status === "failed" ? { failed: FAILURE } : { ok: GITHUB_STATUSES[c.status] } }

/** AWS's card in one of its parity states (`aws-states.ts`). */
export const awsLabItem = (name: string): DetailLabItem => {
	const c = caseOf(AWS_STATES, name)
	return {
		integration: "aws",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ aws: status }),
			}),
		}),
		card: awsLayer(c),
	}
}
const chat = (name: string): DetailLabItem => {
	const c = caseOf(CHAT_STATES, name)
	return {
		integration: "chat-hazel",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ chat: status }),
			}),
		}),
		card: chatLayer(c),
	}
}
const cloudflare = (name: string): DetailLabItem => {
	const c = caseOf(CLOUDFLARE_STATES, name)
	return {
		integration: "cloudflare",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ cloudflare: status }),
			}),
		}),
		card: cloudflareLayer(c),
	}
}
const fleet = (name: string): DetailLabItem => {
	const c = caseOf(FLEET_STATES, name)
	return {
		integration: "fleet",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ fleet: status }),
			}),
		}),
		card: fleetLayer(c),
	}
}
const gcp = (name: string): DetailLabItem => {
	const c = caseOf(GCP_STATES, name)
	return {
		integration: "gcp",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ gcp: status }),
			}),
		}),
		card: gcpLayer(c),
	}
}
const github = (name: string): DetailLabItem => {
	const c = caseOf(GITHUB_STATES, name)
	return { integration: "github", statuses: withStatus(githubStatus(c)), card: githubLayer(c) }
}
const linear = (name: string): DetailLabItem => {
	const c = caseOf(LINEAR_STATES, name)
	return {
		integration: "linear",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ linear: status }),
			}),
		}),
		card: linearLayer(c),
	}
}
const planetscale = (name: string): DetailLabItem => {
	const c = caseOf(PLANETSCALE_STATES, name)
	return {
		integration: "planetscale",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ planetscale: status }),
			}),
			...Option.match(Option.fromUndefinedOr(c.databases), {
				onNone: () => undefined,
				onSome: (databases) => ({ planetscaleDatabases: databases }),
			}),
		}),
		card: planetscaleLayer(c),
	}
}
const prometheus = (name: string): DetailLabItem => {
	const c = caseOf(PROMETHEUS_STATES, name)
	return {
		integration: c.integration ?? "prometheus",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ scrapeTargets: status }),
			}),
		}),
		card: prometheusLayer(c),
	}
}
const railway = (name: string): DetailLabItem => {
	const c = caseOf(RAILWAY_STATES, name)
	return {
		integration: "railway",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ railway: status }),
			}),
		}),
		card: railwayLayer(c),
	}
}
const searchConsole = (name: string): DetailLabItem => {
	const c = caseOf(SEARCH_CONSOLE_STATES, name)
	return {
		integration: "google-search-console",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ searchConsole: status }),
			}),
		}),
		card: searchConsoleLayer(c),
	}
}
const supabase = (name: string): DetailLabItem => {
	const c = caseOf(SUPABASE_STATES, name)
	return {
		integration: "supabase",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ supabase: status }),
			}),
		}),
		card: supabaseLayer(c),
	}
}
const vercel = (name: string): DetailLabItem => {
	const c = caseOf(VERCEL_STATES, name)
	return {
		integration: "vercel",
		statuses: withStatus({
			...Option.match(Option.fromUndefinedOr(c.status), {
				onNone: () => undefined,
				onSome: (status) => ({ vercel: status }),
			}),
		}),
		card: vercelLayer(c),
	}
}

/** Every provider connected, then a few failures: a failed read, revoked access, failing checks. */
export const DETAIL_LAB_ITEMS = {
	cloudflare: cloudflare("live"),
	prometheus: prometheus("list"),
	warpstream: prometheus("list-warpstream"),
	planetscale: planetscale("live"),
	gcp: gcp("several"),
	aws: awsLabItem("receiving"),
	railway: railway("connected"),
	supabase: supabase("projects"),
	vercel: vercel("connected"),
	linear: linear("connected"),
	github: github("connected"),
	"search-console": searchConsole("connected"),
	fleet: fleet("connected"),
	chat: chat("connected"),
	"aws-failed": awsLabItem("failed"),
	"gcp-failing": gcp("failing"),
	"cloudflare-revoked": cloudflare("revoked"),
	"planetscale-webhooks-failing": planetscale("webhooks-failing"),
	"fleet-auth-failed": fleet("auth-failed"),
	"github-discovery-failed": github("discovery-failed"),
} satisfies Record<string, DetailLabItem>

export type DetailLabItemName = keyof typeof DETAIL_LAB_ITEMS

/** The page on `item`'s fixtures with the real app requests, for the shell lab's island. */
export const detailIslandFixturePage = (item: DetailLabItem) => {
	const answers: HubAnswers = { statuses: item.statuses }
	return seededHubPage(answers).pipe(
		Component.provide([Layer.mergeAll(hubFixtureData(answers), item.card), ...appRequestsLayer]),
	)
}
