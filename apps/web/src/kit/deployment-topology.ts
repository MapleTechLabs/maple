import type { V2DeploymentDetail } from "@maple/domain/http/v2"
import { Array as Arr, String as Str } from "effect"

type Call = { readonly sourceService: string; readonly targetService: string }

/** A direct service call or a durable object owned by another service can be verified against
 * service-level trace edges. Queue, storage and other bindings carry different semantics. */
export function compareTopology(
	deployments: readonly V2DeploymentDetail[],
	calls: readonly Call[],
	services: readonly string[],
) {
	const mapped = new Set<string>()
	const declared = new Map<string, Call>()
	const key = (from: string, to: string) => from + "\0" + to
	for (const d of deployments) {
		if (!d.snapshot) continue
		const names = new Map<string, string>()
		for (const resource of d.snapshot.resources)
			if (resource.service) {
				names.set(resource.fqn, resource.service)
				mapped.add(resource.service)
			}
		for (const edge of d.snapshot.edges) {
			if (edge.kind !== "service" && edge.kind !== "durable_object") continue
			const sourceService = names.get(edge.from)
			const targetService = names.get(
				edge.kind === "service" ? edge.to : (Str.split(edge.to, "#")[0] ?? ""),
			)
			if (sourceService && targetService && sourceService !== targetService)
				declared.set(key(sourceService, targetService), { sourceService, targetService })
		}
	}
	const observed = new Set<string>()
	for (const c of calls) observed.add(key(c.sourceService, c.targetService))
	const traffic = new Set(services)
	const both: Call[] = []
	const idle: Call[] = []
	for (const [id, pair] of declared) (observed.has(id) ? both : idle).push(pair)
	return {
		both,
		idle,
		observedOnly: Arr.filter(
			calls,
			(c) =>
				mapped.has(c.sourceService) &&
				mapped.has(c.targetService) &&
				!declared.has(key(c.sourceService, c.targetService)),
		),
		quiet: Arr.filter([...mapped], (s) => !traffic.has(s)),
	}
}

/** These resource types have directly resolvable binding identifiers in the Alchemy parser.
 * Outside clients can still use them, so an absent binding is only a lead. */
export function unboundResources(d: V2DeploymentDetail) {
	if (!d.snapshot) return []
	const connected = new Set<string>()
	for (const e of d.snapshot.edges) {
		if (e.kind === "depends_on") continue
		connected.add(e.from)
		connected.add(e.to)
	}
	return Arr.filter(
		d.snapshot.resources,
		(r) =>
			!connected.has(r.fqn) &&
			(r.ids.bucketName !== undefined ||
				r.ids.queueName !== undefined ||
				r.ids.namespaceId !== undefined),
	)
}

/** Suggest only exact billed identifiers with a single declared owner. A shared resource is
 * ambiguous. The cost dialog still requires confirmation and existing links always win. */
export function costOwner(deployments: readonly V2DeploymentDetail[], value: string) {
	const owners = new Set<string>()
	for (const d of deployments) {
		if (!d.snapshot) continue
		const names = new Map(Arr.map(d.snapshot.resources, (r) => [r.fqn, r.service] as const))
		for (const r of d.snapshot.resources) {
			const ids = r.ids
			if (
				!value ||
				![
					ids.workerName,
					ids.serviceName,
					ids.bucketName,
					ids.queueName,
					ids.queueId,
					ids.databaseName,
					ids.namespaceId,
					ids.workflowName,
				].includes(value)
			)
				continue
			if (r.service) owners.add(r.service)
			else {
				let hasOwner = false
				for (const e of d.snapshot.edges) {
					if (e.kind === "depends_on") continue
					const source =
						e.to === r.fqn
							? e.from
							: e.kind === "queue_consumer" && e.from === r.fqn
								? e.to
								: undefined
					if (source === undefined) continue
					const owner = names.get(source)
					if (!owner) return undefined
					owners.add(owner)
					hasOwner = true
				}
				if (!hasOwner) return undefined
			}
		}
	}
	return owners.size === 1 ? [...owners][0] : undefined
}
