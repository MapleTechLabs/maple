/**
 * From an infrastructure entity to its telemetry: the calls that read the spans and logs whose
 * resource names the entity, and the services running there. Each is a typed next call with the
 * resource filter filled in, so the registry checks it against its target tool before it is shown.
 */
import type { InfraEntityKind } from "@maple/domain/mcp-outputs"
import { Option, Record as Rec } from "effect"
import { doc, type NextCall } from "./tool-doc"

/** The resource attribute that names an entity on its spans and logs, and the value to match. */
export interface ResourceFilter {
	readonly key: string
	readonly value: string
	/** Whether the entity's own code is traced. A provider's polled logs come with no spans. */
	readonly traced: boolean
}

export interface PivotTarget {
	readonly kind: InfraEntityKind
	readonly name: string
	readonly workloadKind?: string | undefined
	/** Identity facts the read found (a container's id, a Vercel project's id). */
	readonly details?: Readonly<Record<string, string>> | undefined
}

const traced = (key: string, value: string): Option.Option<ResourceFilter> =>
	Option.some({ key, value, traced: true })

/** None for a kind whose telemetry carries no resource attribute naming it. */
export const resourceFilterOf = (target: PivotTarget): Option.Option<ResourceFilter> => {
	const detail = (key: string) => Option.filter(Rec.get(target.details ?? {}, key), (value) => value !== "")
	switch (target.kind) {
		case "host":
			return traced("host.name", target.name)
		case "pod":
			return traced("k8s.pod.name", target.name)
		case "node":
			return traced("k8s.node.name", target.name)
		case "container":
			// The name repeats across hosts; the id, when the collector reports it, does not.
			return Option.orElse(
				Option.map(detail("container id"), (id) => ({
					key: "container.id",
					value: id,
					traced: true,
				})),
				() => traced("container.name", target.name),
			)
		case "workload":
			return Option.flatMap(Option.fromNullishOr(target.workloadKind), (kind) =>
				traced(`k8s.${kind}.name`, target.name),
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

/** The traces of spans that ran on the entity. */
export const tracesCall = (filter: ResourceFilter, window: PivotWindow, why: string): NextCall =>
	doc.next("search_traces", { attribute_key: filter.key, attribute_value: filter.value, ...window }, why)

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
			...window,
		},
		why,
	)

/** Log volume by severity from the entity: the log read that takes a resource filter. */
export const logsCall = (filter: ResourceFilter, window: PivotWindow, why: string): NextCall =>
	doc.next(
		"query_data",
		{
			source: "logs",
			kind: "timeseries",
			group_by: "severity",
			attribute_key: filter.key,
			attribute_value: filter.value,
			attribute_scope: "resource",
			...window,
		},
		why,
	)
