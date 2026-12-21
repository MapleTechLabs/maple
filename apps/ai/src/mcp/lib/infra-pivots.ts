/**
 * From an infrastructure entity to its telemetry: the calls that read the spans and logs whose
 * resource names the entity, and the services running there. Each is a typed next call with the
 * resource filter filled in, so the registry checks it against its target tool before it is shown.
 */
import type { InfraEntityKind } from "@maple/domain/mcp-outputs"
import { Option, Record as Rec } from "effect"
import { stringifyJson } from "./json"
import { doc, type NextCall } from "./tool-doc"

/** A second resource attribute that tells same-named entities apart (a pod's namespace). */
export interface Qualifier {
	readonly key: string
	readonly value: string
	/** What it is, for the reason of a call that cannot apply it. */
	readonly noun: string
	/** Whether inspect_infra's entity carries it, so that tool's calls apply it. */
	readonly inspected: boolean
}

/** The resource attribute that names an entity on its spans and logs, and the value to match. */
export interface ResourceFilter {
	readonly key: string
	readonly value: string
	/** Whether the entity's own code is traced. A provider's polled logs come with no spans. */
	readonly traced: boolean
	/** Set when the name alone can match another entity: the same pod name in two namespaces. */
	readonly within?: Qualifier | undefined
}

export interface PivotTarget {
	readonly kind: InfraEntityKind
	readonly name: string
	readonly workloadKind?: string | undefined
	readonly namespace?: string | undefined
	readonly cluster?: string | undefined
	readonly host?: string | undefined
	/** Identity facts the read found (a container's id, a Vercel project's id). */
	readonly details?: Readonly<Record<string, string>> | undefined
}

const qualifier = (
	key: string,
	noun: string,
	value: string | undefined,
	inspected = true,
	allowEmpty = false,
): Qualifier | undefined =>
	value === undefined || (!allowEmpty && value === "") ? undefined : { key, value, noun, inspected }

const traced = (key: string, value: string, within?: Qualifier): Option.Option<ResourceFilter> =>
	Option.some({ key, value, traced: true, within })

/** None for a kind whose telemetry carries no resource attribute naming it. */
export const resourceFilterOf = (target: PivotTarget): Option.Option<ResourceFilter> => {
	const detail = (key: string) => Option.filter(Rec.get(target.details ?? {}, key), (value) => value !== "")
	const namespace = qualifier("k8s.namespace.name", "namespace", target.namespace)
	switch (target.kind) {
		case "host":
			return traced("host.name", target.name)
		case "pod":
			return traced("k8s.pod.name", target.name, namespace)
		case "node":
			return traced(
				"k8s.node.name",
				target.name,
				qualifier("k8s.cluster.name", "cluster", target.cluster, true, true),
			)
		case "container":
			// The name repeats across hosts; the id, when the collector reports it, does not.
			return Option.orElse(
				Option.flatMap(detail("container id"), (id) => traced("container.id", id)),
				() => traced("container.name", target.name, qualifier("host.name", "host", target.host)),
			)
		case "workload":
			return Option.flatMap(Option.fromNullishOr(target.workloadKind), (kind) =>
				traced(`k8s.${kind}.name`, target.name, namespace),
			)
		case "vercel_project":
			// The name can be a fallback (service name or id); the id is on every drain log.
			return Option.some({
				key: "vercel.project.id",
				value: Option.getOrElse(detail("Project id"), () => target.name),
				traced: false,
			})
		case "supabase_project":
			return Option.some({ key: "supabase.project.ref", value: target.name, traced: false })
		case "cloudflare_zone":
		case "cloudflare_worker":
		case "railway_service":
		case "planetscale_database":
		case "aws_resource":
		case "gcp_workload":
			return Option.none()
	}
}

export interface PivotWindow {
	readonly start_time: string
	readonly end_time: string
}

/**
 * The traces of spans that ran on the entity. search_traces takes one attribute, so a qualifier is
 * not applied and the reason says so. `narrowedBelow` is for a call set whose later calls add it.
 */
export const tracesCall = (
	filter: ResourceFilter,
	window: PivotWindow,
	why: string,
	narrowedBelow = false,
): NextCall =>
	doc.next(
		"search_traces",
		{ attribute_key: filter.key, attribute_value: filter.value, ...window },
		filter.within === undefined
			? why
			: `${why} (matches this name in every ${filter.within.noun}; ${
					narrowedBelow
						? `the calls below add ${filter.within.key}`
						: filter.within.inspected
							? `inspect_infra on it gives calls narrowed by ${filter.within.key}`
							: `query_data attribute_filters on ${filter.within.key} narrows it`
				})`,
	)

/** The qualifier as query_data's extra condition, which that tool takes as JSON. */
const withinArg = (filter: ResourceFilter) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(filter.within), (within) =>
			stringifyJson([{ key: within.key, value: within.value, scope: "resource" }]),
		),
	)

/** The services whose spans carry the entity's resource attribute, busiest first. */
export const servicesCall = (filter: ResourceFilter, window: PivotWindow, why: string): NextCall =>
	doc.next(
		"query_data",
		{
			source: "traces",
			kind: "breakdown",
			group_by: "service",
			attribute_key: filter.key,
			attribute_value: filter.value,
			attribute_scope: "resource",
			attribute_filters: withinArg(filter),
			...window,
		},
		why,
	)

/** The entity's log entries, newest first: its resource attribute, and the qualifier when it has one. */
export const logsCall = (filter: ResourceFilter, window: PivotWindow, why: string): NextCall =>
	doc.next(
		"search_logs",
		{
			attribute_filters: stringifyJson([
				{ key: filter.key, value: filter.value, scope: "resource" },
				...(filter.within === undefined
					? []
					: [{ key: filter.within.key, value: filter.within.value, scope: "resource" }]),
			]),
			...window,
		},
		why,
	)

/** Log volume by severity from the entity, to see when it got loud before reading entries. */
export const logVolumeCall = (filter: ResourceFilter, window: PivotWindow, why: string): NextCall =>
	doc.next(
		"query_data",
		{
			source: "logs",
			kind: "timeseries",
			group_by: "severity",
			attribute_key: filter.key,
			attribute_value: filter.value,
			attribute_scope: "resource",
			attribute_filters: withinArg(filter),
			...window,
		},
		why,
	)
