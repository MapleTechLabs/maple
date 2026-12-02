import { AuditTrailCategory, AuditTrailOutcome, AuditTrailProvider } from "@maple/domain/audit-trail"
import type { AuditTrailEntry } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { labelIn } from "../../../../page/security/kit/audit-labels"
import { detectionFormHref } from "../../../../page/security/kit/detection-format"
import type { AuditTrailSourcesResponse } from "@maple/domain/http"
import type { SecurityAuditLogSearch } from "../../../../route/search"

export type Search = SecurityAuditLogSearch

// The Security audit log's readings (Effect UI). What the audit log shows of an event: who acted and on what. The names of platforms, categories
// and outcomes are in `../kit/audit-labels`.

const ACTOR_TYPE_LABEL = {
	user: "User",
	service: "Service",
	system: "System",
	unknown: "Unknown actor",
} as const

export const actorTypeLabel = (type: string): string => labelIn(ACTOR_TYPE_LABEL, type)

/** Who acted: their name, else email, else id, else what kind of actor it was. */
export const actorText = (event: AuditTrailEntry): string =>
	event.actor.name ?? event.actor.email ?? event.actor.id ?? actorTypeLabel(event.actor.type)

/** A second line under the actor when the first is a name: the email or id that tells two apart. */
export const actorDetail = (event: AuditTrailEntry): string | null =>
	event.actor.name === null ? null : (event.actor.email ?? event.actor.id)

/** What was acted on: its name or id, null when the event names nothing. */
export const targetText = (event: AuditTrailEntry): string | null => event.target.name ?? event.target.id

/** Anything but a success gets a mark in the list: an unknown outcome must not read as one. */
export const isMarked = (event: AuditTrailEntry): boolean => event.outcome !== "success"

export const isFiltered = (search: Search): boolean =>
	search.provider !== undefined ||
	search.category !== undefined ||
	search.outcome !== undefined ||
	search.actor !== undefined

const isProvider = Schema.is(AuditTrailProvider)
const isCategory = Schema.is(AuditTrailCategory)
const isOutcome = Schema.is(AuditTrailOutcome)

/**
 * The detection editor prefilled with the filters a detection can hold: the platform, category
 * and outcome. Never the actor: a detection cannot name a person. Null when none of them is set.
 */
export const alertHref = (search: Search): string | null => {
	const provider = isProvider(search.provider) ? search.provider : undefined
	const category = isCategory(search.category) ? search.category : undefined
	const outcome = isOutcome(search.outcome) ? search.outcome : undefined
	return provider === undefined && category === undefined && outcome === undefined
		? null
		: detectionFormHref({ provider, category, outcome })
}

/** The API refused the viewer: the same thing the session says for a member without the permission. */
export const isForbidden = (failure: LoadFailure): boolean => failure.code === "audit_trail_forbidden"

/** Base UI selects need a real value for "all platforms"; it never reaches the URL. */
export const ALL_PROVIDERS = "__all__"

/**
 * What the session says: `denied` only when it answered and `audit_log:read` is missing. A session
 * that could not answer leaves the API the last word. Self-hosted has one role and reads at once.
 */
export const auditAccessOf = (
	requiresSession: boolean,
	grants: AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null>,
): "unknown" | "ask" | "denied" => {
	if (!requiresSession) return "ask"
	if (AsyncResult.isInitial(grants)) return "unknown"
	if (!AsyncResult.isSuccess(grants) || grants.value === null) return "ask"
	return grants.value.length === 0 || Policy.can(grants.value, "audit_log:read") ? "ask" : "denied"
}

/**
 * The platforms the filter offers: the ones connected here, or with events in the window, plus the
 * one the URL already filters on. Every platform until the sources answer, so the filter still works.
 */
export const filterProviders = (
	sources: AsyncResult.AsyncResult<AuditTrailSourcesResponse, unknown>,
	search: Search,
): ReadonlyArray<string> => {
	if (!AsyncResult.isSuccess(sources)) return AuditTrailProvider.literals
	const shown = Arr.map(
		Arr.filter(sources.value.sources, (source) => source.state !== "not_connected" || source.events > 0),
		(source) => source.provider,
	)
	const current = search.provider
	return current === undefined || shown.includes(current) ? shown : [...shown, current]
}

/** `search` with one filter set, or dropped when the value is empty. */
export const withFilter = (search: Search, filter: keyof Search, value: string): Search => {
	const { [filter]: _dropped, ...rest } = search
	return value === "" ? rest : { ...rest, [filter]: value }
}
