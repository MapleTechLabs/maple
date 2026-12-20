import type { V2DeploymentDetail } from "@maple/domain/http/v2"
import { WIRING_KIND_LABEL } from "./deployment-wiring"
import { Array as Arr, String as Str } from "effect"

// Match deployment bindings to service calls and resolve resource ownership.
export type Call = { readonly sourceService: string; readonly targetService: string }

type DeclaredCall = Call & {
	readonly deployment: V2DeploymentDetail
	readonly bindings: Set<string>
}

/** A direct service call or a durable object owned by another service can be verified against
 * service-level trace edges. Queue, storage and other bindings carry different semantics. */
export function compareTopology(
	deployments: readonly V2DeploymentDetail[],
	calls: readonly Call[],
	services: readonly string[],
) {
	// Worker names are scoped to a Cloudflare account. Older snapshots without an
	// account can still resolve local edges by FQN, but cannot prove cross-stack calls.
	const workerKey = (d: V2DeploymentDetail, accountId: string, name: string) =>
		Arr.join([d.environment ?? "", d.snapshot?.region ?? "", accountId, name], "\0")
	const workers = new Map<string, string | null>()
	for (const d of deployments) {
		for (const r of d.snapshot?.resources ?? []) {
			if (r.type !== "Cloudflare.Worker" || !r.ids.workerName || !r.ids.accountId) continue
			const id = workerKey(d, r.ids.accountId, r.ids.workerName)
			workers.set(id, workers.has(id) ? null : (r.service ?? null))
		}
	}
	const mapped = new Set<string>()
	const declared = new Map<string, DeclaredCall>()
	const key = (from: string, to: string) => `${from}\0${to}`
	for (const d of deployments) {
		if (!d.snapshot) continue
		const resources = new Map(Arr.map(d.snapshot.resources, (r) => [r.fqn, r] as const))
		for (const resource of d.snapshot.resources) if (resource.service) mapped.add(resource.service)
		for (const edge of d.snapshot.edges) {
			if (edge.kind !== "service" && edge.kind !== "durable_object") continue
			const source = resources.get(edge.from)
			if (!source?.service) continue
			const sourceService = source.service
			const target = edge.kind === "service" ? edge.to : (Str.split(edge.to, "#")[0] ?? "")
			const prefix = "external:worker/"
			const external = Str.startsWith(prefix)(target)
			let targetService: string | null | undefined
			if (external) {
				if (source.type !== "Cloudflare.Worker" || !source.ids.accountId) continue
				targetService = workers.get(
					workerKey(d, source.ids.accountId, Str.slice(prefix.length)(target)),
				)
			} else targetService = resources.get(target)?.service
			if (!targetService || sourceService === targetService) continue
			// ReadTopology is newest first. Link to the snapshot that declared this pair,
			// which may differ from the most recent snapshot mentioning either service.
			const id = key(sourceService, targetService)
			const pair = declared.get(id) ?? {
				sourceService,
				targetService,
				deployment: d,
				bindings: new Set<string>(),
			}
			if (pair.deployment === d) {
				pair.bindings.add(edge.via ?? WIRING_KIND_LABEL[edge.kind])
				declared.set(id, pair)
			}
		}
	}
	const observed = new Set<string>()
	for (const c of calls) observed.add(key(c.sourceService, c.targetService))
	const traffic = new Set(services)
	const both: DeclaredCall[] = []
	const idle: DeclaredCall[] = []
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
