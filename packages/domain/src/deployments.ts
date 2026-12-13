/**
 * A deployment snapshot: the resource graph one deploy of one stack and stage left behind, as Maple
 * stores it. Built from infrastructure state (Alchemy first) by an allowlist, so what leaves the
 * machine is identity and wiring only: never a resource's props, never a value outside the allowlist.
 * The server cannot see the raw state, so the schema here is closed: an identity key outside
 * {@link IDENTITY_KEYS} is a decode failure, not a stored value.
 */
import {
	Number as Num,
	Array as Arr,
	Hash,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
	type Types,
} from "effect"

export const DEPLOYMENT_SNAPSHOT_VERSION = 1
/** Bumped whenever {@link snapshotFromAlchemyState} reads state differently. */
export const ALCHEMY_PARSER_VERSION = 2
/** Resources one snapshot may carry; Maple's own prd stack has 134. */
export const DEPLOYMENT_MAX_RESOURCES = 2000
/** Edges one snapshot may carry. */
export const DEPLOYMENT_MAX_EDGES = 10000
/** Services one record may name, as the endpoint accepts. */
export const DEPLOYMENT_MAX_SERVICES = 200
/** Encoded bytes one snapshot may take; Maple's own prd stack takes 44 KB. */
export const DEPLOYMENT_MAX_SNAPSHOT_BYTES = 1_000_000

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The snapshot's size as JSON, in UTF-8 bytes. */
export const snapshotBytes = (snapshot: unknown): number =>
	new TextEncoder().encode(encodeJson(snapshot)).byteLength

/** Whether the endpoint accepts this snapshot's size: resources, edges and bytes within the caps. */
export const snapshotFitsCaps = (snapshot: {
	readonly resources: ReadonlyArray<unknown>
	readonly edges: ReadonlyArray<unknown>
}): boolean =>
	snapshot.resources.length <= DEPLOYMENT_MAX_RESOURCES &&
	snapshot.edges.length <= DEPLOYMENT_MAX_EDGES &&
	snapshotBytes(snapshot) <= DEPLOYMENT_MAX_SNAPSHOT_BYTES

/**
 * Output keys kept from a resource. Everything else is dropped: outputs hold secrets (a key pair's
 * private key, a role's password and connection URL, an API token's value). A key a provider adds
 * later is dropped until it is listed here. Only string and number values are kept, never nested.
 */
export const IDENTITY_KEYS = [
	"workerName",
	"accountId",
	"scriptName",
	"bucketName",
	"queueName",
	"queueId",
	"namespaceId",
	"workflowName",
	"className",
	"gatewayId",
	"databaseName",
	"clusterName",
	"serviceName",
	"containerName",
	"logGroupName",
	"loadBalancerName",
	"targetGroupName",
	"applicationName",
	"versionId",
	"deploymentId",
] as const
export type IdentityKey = (typeof IDENTITY_KEYS)[number]
const identityKeySet: ReadonlySet<string> = new Set(IDENTITY_KEYS)
const isIdentityKey = (key: string, resourceType: unknown) =>
	identityKeySet.has(key) && (key !== "accountId" || resourceType === "Cloudflare.Worker")

/**
 * The only plain-text bindings read, and only for the declared `service.name`. `Maple.Telemetry`
 * binds `MAPLE_SERVICE_NAME`; a Worker configured the OpenTelemetry way binds `OTEL_SERVICE_NAME`.
 */
export const SERVICE_NAME_BINDINGS = ["MAPLE_SERVICE_NAME", "OTEL_SERVICE_NAME"] as const

const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))

export const DeploymentResource = Schema.Struct({
	/** Fully qualified name in the stack, stable across updates (Alchemy's FQN). */
	fqn: Label,
	/** Provider type, e.g. `Cloudflare.Worker`, `AWS.ECS.Service`. */
	type: Label,
	/**
	 * The tool's lifecycle status when the state was read: `created` and `updated` are settled,
	 * `creating`, `updating`, `replacing` and `deleting` mean the deploy stopped part way.
	 */
	status: Schema.String.check(Schema.isMaxLength(64)),
	/** The `service.name` the resource declares it reports as, when it declares one. */
	service: Schema.optionalKey(Label),
	/** An independently built service can have its own expected revision. */
	release: Schema.optionalKey(Label),
	/** Identity values only (physical names, ids); keys from {@link IDENTITY_KEYS}. */
	ids: Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(1024))),
}).check(
	Schema.makeFilter(({ ids, type }) => Arr.every(Rec.keys(ids), (key) => isIdentityKey(key, type)), {
		expected: `identity keys only (${Arr.join(IDENTITY_KEYS, ", ")}), accountId only on Cloudflare.Worker`,
	}),
)
export type DeploymentResource = typeof DeploymentResource.Type

export const DeploymentEdgeKind = Schema.Literals([
	"depends_on",
	"service",
	"queue",
	"queue_consumer",
	"r2_bucket",
	"kv_namespace",
	"hyperdrive",
	"durable_object",
	"workflow",
	"ai",
	"send_email",
	"other",
])
export type DeploymentEdgeKind = typeof DeploymentEdgeKind.Type

export const DeploymentEdge = Schema.Struct({
	from: Label,
	/** A resource FQN, or `external:<kind>/<name>` for a target the stack does not own. */
	to: Label,
	kind: DeploymentEdgeKind,
	/** The binding name the code uses, e.g. `MAPLE_DB`. */
	via: Schema.optionalKey(Label),
})
export type DeploymentEdge = typeof DeploymentEdge.Type

export const DeploymentSnapshot = Schema.Struct({
	v: Schema.Literal(DEPLOYMENT_SNAPSHOT_VERSION),
	source: Schema.Literals(["alchemy"]),
	/** The parser that read the state, so a stored snapshot says how it was made. */
	parser: Schema.Number,
	/** Optional telemetry region, matched exactly against maple.region. */
	region: Schema.optionalKey(Label),
	resources: Schema.Array(DeploymentResource).check(Schema.isMaxLength(DEPLOYMENT_MAX_RESOURCES)),
	edges: Schema.Array(DeploymentEdge).check(Schema.isMaxLength(DEPLOYMENT_MAX_EDGES)),
})
export type DeploymentSnapshot = typeof DeploymentSnapshot.Type

const ResourceRef = Schema.Struct({ fqn: Schema.String, type: Schema.String })

/** What changed between two snapshots of the same stack and stage, computed when read. */
export const DeploymentDiff = Schema.Struct({
	added: Schema.Array(ResourceRef),
	removed: Schema.Array(ResourceRef),
	/** Resources whose identity changed: a replacement, or a new Worker version. */
	changed: Schema.Array(
		Schema.Struct({ fqn: Schema.String, type: Schema.String, keys: Schema.Array(Schema.String) }),
	),
	/** Resources a deploy left part way (`creating`, `updating`, `replacing`, `deleting`). */
	unsettled: Schema.Array(
		Schema.Struct({ fqn: Schema.String, type: Schema.String, status: Schema.String }),
	),
	edgesAdded: Schema.Array(DeploymentEdge),
	edgesRemoved: Schema.Array(DeploymentEdge),
})
export type DeploymentDiff = typeof DeploymentDiff.Type

/** How the deploy ended. A failed deploy is recorded too: a partial apply is what an investigation needs. */
export const DeploymentOutcome = Schema.Literals(["succeeded", "failed"])
export type DeploymentOutcome = typeof DeploymentOutcome.Type

// --- Alchemy state -> snapshot ----------------------------------------------------------------

type Obj = Readonly<Record<string, unknown>>
const isRecord = (u: unknown): u is Obj => typeof u === "object" && u !== null && !Arr.isArray(u)
const str = (u: unknown): Option.Option<string> =>
	typeof u === "string" && u.length > 0 ? Option.some(u) : Option.none()
const field = (u: unknown, key: string): Option.Option<string> => (isRecord(u) ? str(u[key]) : Option.none())

const identityOf = (attr: unknown, resourceType: unknown): Partial<Record<IdentityKey, string>> =>
	isRecord(attr)
		? Rec.fromEntries(
				Arr.map(
					Arr.filter(
						Rec.toEntries(attr),
						([key, value]) =>
							isIdentityKey(key, resourceType) &&
							((typeof value === "string" && value.length > 0) || typeof value === "number"),
					),
					([key, value]) => [key, Str.slice(0, 1024)(String(value))] as const,
				),
			)
		: {}

/** Every binding object a Worker record holds; bindings nest as `bindings[].data.bindings[]`. */
const workerBindings = (record: Obj): ReadonlyArray<Obj> =>
	Arr.flatMap(Arr.isArray(record.bindings) ? record.bindings : [], (b: unknown) => {
		const data = isRecord(b) ? b.data : undefined
		const inner = isRecord(data) ? data.bindings : undefined
		return Arr.isArray(inner) ? Arr.filter(inner, isRecord) : []
	})

/** The declared `service.name`: the first of {@link SERVICE_NAME_BINDINGS} bound as plain text. */
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

const declaredService = (bindings: ReadonlyArray<Obj>): Option.Option<string> =>
	Arr.findFirst(SERVICE_NAME_BINDINGS, (name) =>
		Arr.some(bindings, (b) => b.type === "plain_text" && b.name === name),
	).pipe(
		Option.flatMap((name) => Arr.findFirst(bindings, (b) => b.type === "plain_text" && b.name === name)),
		Option.flatMap((b) => str(b.text)),
		// Alchemy binds a JSON-looking value (`"2048"`) JSON-encoded; the Worker reads it unpacked.
		Option.map((s) => (Str.startsWith('"')(s) ? Option.getOrElse(decodeJsonString(s), () => s) : s)),
		// Empty or over 256 characters is a name the record schema refuses: drop it, keep the resource.
		Option.filter((s) => fitsLabel(s)),
	)

export interface AlchemySnapshotResult {
	readonly snapshot: DeploymentSnapshot
	/** Records that were not resources (stage outputs, actions), had no type, or a name over 256 characters. */
	readonly skipped: number
}

/**
 * Builds a snapshot from `alchemy state read <stack>/<stage> --recursive` output: an object keyed by
 * state path whose values are resource records. Tolerant by design (Alchemy's state shape is still
 * moving): an unexpected record is skipped, and a caller that gets no resources back should fall
 * back to recording the release alone rather than an empty graph.
 */
// A name the record schema would refuse skips that one row instead of the whole record.
const fitsLabel = (s: string) => s.length >= 1 && s.length <= 256

export const snapshotFromAlchemyState = (
	state: unknown,
	serviceOverrides: ReadonlyMap<string, string> = new Map(),
	options: { readonly releases?: ReadonlyMap<string, string>; readonly region?: string | undefined } = {},
): AlchemySnapshotResult => {
	const records = isRecord(state) ? Rec.values(state) : []
	const resourceRecords = Arr.filter(
		records,
		(r): r is Obj =>
			isRecord(r) &&
			typeof r.resourceType === "string" &&
			typeof r.fqn === "string" &&
			fitsLabel(r.resourceType) &&
			fitsLabel(r.fqn),
	)
	const resources: ReadonlyArray<DeploymentResource> = Arr.map(resourceRecords, (r) => {
		const fqn = String(r.fqn)
		// An override the record schema would refuse is ignored, like an oversized name.
		const release = options.releases?.get(fqn)
		const override = Option.filter(Option.fromNullishOr(serviceOverrides.get(fqn)), fitsLabel)
		const service = Option.orElse(override, () =>
			r.resourceType === "Cloudflare.Worker" ? declaredService(workerBindings(r)) : Option.none(),
		)
		return {
			fqn,
			type: String(r.resourceType),
			status: Str.slice(0, 64)(Option.getOrElse(str(r.status), () => "unknown")),
			...Option.match(service, { onNone: () => ({}), onSome: (s) => ({ service: s }) }),
			...(release !== undefined && fitsLabel(release) ? { release } : undefined),
			ids: identityOf(r.attr, r.resourceType),
		}
	})

	const index = (type: string, key: IdentityKey) =>
		new Map(
			Arr.flatMap(resources, (r) => {
				const id = r.ids[key]
				return r.type === type && id !== undefined ? [[id, r.fqn] as const] : []
			}),
		)
	const workers = index("Cloudflare.Worker", "workerName")
	const buckets = index("Cloudflare.R2.Bucket", "bucketName")
	const queuesByName = index("Cloudflare.Queues.Queue", "queueName")
	const queuesById = index("Cloudflare.Queues.Queue", "queueId")
	const kv = index("Cloudflare.KV.Namespace", "namespaceId")
	const workflows = index("Cloudflare.Workflow", "workflowName")
	const resolve = (map: ReadonlyMap<string, string>, kind: string, key: Option.Option<string>) =>
		Option.match(key, {
			onNone: () => `external:${kind}`,
			onSome: (k) => map.get(k) ?? Str.slice(0, 256)(`external:${kind}/${k}`),
		})

	const bindingEdge = (fqn: string, b: Obj): Option.Option<DeploymentEdge> => {
		const type = Option.getOrElse(str(b.type), () => "")
		// Value bindings (plain text, secrets, JSON) carry values, not wiring, and are never read.
		if (type === "" || type === "plain_text" || type === "secret_text" || type === "json")
			return Option.none()
		if (type === "ratelimit" || type === "version_metadata" || type === "secrets_store_secret")
			return Option.none()
		const via = Option.getOrUndefined(Option.map(str(b.name), Str.slice(0, 256)))
		const edge = (to: string, kind: DeploymentEdgeKind): Option.Option<DeploymentEdge> =>
			Option.some(via === undefined ? { from: fqn, to, kind } : { from: fqn, to, kind, via })
		switch (type) {
			case "service":
				return edge(resolve(workers, "worker", str(b.service)), "service")
			case "queue":
				return edge(resolve(queuesByName, "queue", str(b.queueName)), "queue")
			case "r2_bucket":
				return edge(resolve(buckets, "r2", str(b.bucketName)), "r2_bucket")
			case "kv_namespace":
				return edge(resolve(kv, "kv", str(b.namespaceId)), "kv_namespace")
			case "workflow":
				return edge(resolve(workflows, "workflow", str(b.workflowName)), "workflow")
			case "hyperdrive":
				// Hyperdrive configs are often referenced, not owned; the id resolves through Maple's inventory.
				return edge(resolve(new Map(), "hyperdrive", str(b.id)), "hyperdrive")
			case "durable_object_namespace": {
				const cls = Option.getOrElse(str(b.className), () => "")
				const owner = Option.match(str(b.scriptName), {
					onNone: () => `${fqn}#${cls}`,
					// The class stays in the target, so moving a binding to another class is a change.
					onSome: (script) =>
						`${workers.get(script) ?? `external:worker/${script}`}${cls === "" ? "" : `#${cls}`}`,
				})
				return edge(Str.slice(0, 256)(owner), "durable_object")
			}
			case "ai":
				return edge("external:workers-ai", "ai")
			case "send_email":
				return edge("external:email", "send_email")
			default:
				// A type this reader does not know may be a secret's: keep the wiring, not its name.
				return Option.some({ from: fqn, to: Str.slice(0, 256)(`external:${type}`), kind: "other" })
		}
	}

	const edges = Arr.flatMap(resourceRecords, (r): ReadonlyArray<DeploymentEdge> => {
		const fqn = String(r.fqn)
		const dependsOn = Arr.flatMap(Arr.isArray(r.downstream) ? r.downstream : [], (dep: unknown) =>
			typeof dep === "string" && dep.length > 0 && dep.length <= 256
				? [{ from: dep, to: fqn, kind: "depends_on" as const }]
				: [],
		)
		if (r.resourceType === "Cloudflare.Queues.Consumer") {
			return [
				...dependsOn,
				{
					from: resolve(queuesById, "queue", field(r.attr, "queueId")),
					to: resolve(workers, "worker", field(r.attr, "scriptName")),
					kind: "queue_consumer",
				},
			]
		}
		if (r.resourceType !== "Cloudflare.Worker") return dependsOn
		return [...dependsOn, ...Arr.getSomes(Arr.map(workerBindings(r), (b) => bindingEdge(fqn, b)))]
	})

	return {
		snapshot: {
			v: DEPLOYMENT_SNAPSHOT_VERSION,
			source: "alchemy",
			parser: ALCHEMY_PARSER_VERSION,
			...(options.region !== undefined && fitsLabel(options.region)
				? { region: options.region }
				: undefined),
			resources: Arr.sort(
				resources,
				Order.mapInput(Order.String, (r: DeploymentResource) => r.fqn),
			),
			edges: Arr.sort(
				Arr.dedupeWith(edges, (a, b) => edgeKey(a) === edgeKey(b)),
				Order.mapInput(Order.String, edgeKey),
			),
		},
		skipped: Num.subtract(records.length, resourceRecords.length),
	}
}

const IDEMPOTENCY_KEY_MAX = 256

/**
 * `<run>:<stack>/<stage>:<outcome>`, within the server's 256 characters. One too long keeps a
 * readable prefix of the run and ends in a 32-bit hash of the whole key and its length, so keys
 * that differ anywhere almost surely stay apart.
 */
export const idempotencyKeyOf = (run: string, stack: string, stage: string, outcome: string): string => {
	const full = `${run}:${stack}/${stage}:${outcome}`
	if (full.length <= IDEMPOTENCY_KEY_MAX) return full
	const digest = `h${(Hash.string(full) >>> 0).toString(36)}x${full.length}`
	return `${Str.slice(0, Num.subtract(Num.subtract(Num.subtract(IDEMPOTENCY_KEY_MAX, digest.length), outcome.length), 2))(run)}:${digest}:${outcome}`
}

// --- diff -------------------------------------------------------------------------------------

const edgeKey = (e: DeploymentEdge) => `${e.from}|${e.kind}|${e.to}|${e.via ?? ""}`
// `replaced`: the new generation is live and only the old one's cleanup is left, so it is settled.
const SETTLED: ReadonlySet<string> = new Set(["created", "updated", "replaced", "unknown"])

/** Whether a resource status is a finished one (a row without a status counts as finished). */
export const isSettledStatus = (status: string): boolean => SETTLED.has(status)

/** What `next` changed against `previous`; a first deploy has everything added. */
export const diffSnapshots = (
	previous: DeploymentSnapshot | undefined,
	next: DeploymentSnapshot,
): DeploymentDiff => {
	const before = new Map(Arr.map(previous?.resources ?? [], (r) => [r.fqn, r] as const))
	const after = new Map(Arr.map(next.resources, (r) => [r.fqn, r.type] as const))
	// A resource whose type changed under the same name was replaced: removed, then added.
	const kept = (fqn: string, type: string) => before.get(fqn)?.type === type
	const beforeEdges = new Set(Arr.map(previous?.edges ?? [], edgeKey))
	const afterEdges = new Set(Arr.map(next.edges, edgeKey))
	// Parser 1 did not collect Worker account IDs or per-resource releases. A missing
	// value on that side is unknown. Other identity fields remain comparable.
	const metadataChanged = (a: string | undefined, b: string | undefined) =>
		a !== b && (a !== undefined || (previous?.parser ?? 0) >= 2) && (b !== undefined || next.parser >= 2)
	return {
		added: Arr.flatMap(next.resources, (r) =>
			kept(r.fqn, r.type) ? [] : [{ fqn: r.fqn, type: r.type }],
		),
		removed: Arr.flatMap(previous?.resources ?? [], (r) =>
			after.get(r.fqn) === r.type ? [] : [{ fqn: r.fqn, type: r.type }],
		),
		changed: Arr.flatMap(next.resources, (r) => {
			const old = before.get(r.fqn)
			if (old === undefined || old.type !== r.type) return []
			// A changed declared service name counts too: it moves the resource to another service.
			const keys: ReadonlyArray<string> = [
				...Arr.filter(IDENTITY_KEYS, (k) =>
					k === "accountId" ? metadataChanged(old.ids[k], r.ids[k]) : old.ids[k] !== r.ids[k],
				),
				...(old.service === r.service ? [] : ["service"]),
				...(metadataChanged(old.release, r.release) ? ["release"] : []),
			]
			return keys.length === 0 ? [] : [{ fqn: r.fqn, type: r.type, keys }]
		}),
		unsettled: Arr.flatMap(next.resources, (r) =>
			SETTLED.has(r.status) ? [] : [{ fqn: r.fqn, type: r.type, status: r.status }],
		),
		edgesAdded: Arr.filter(next.edges, (e) => !beforeEdges.has(edgeKey(e))),
		edgesRemoved: Arr.filter(previous?.edges ?? [], (e) => !afterEdges.has(edgeKey(e))),
	}
}

// --- The record a deploy sends ---------------------------------------------------------------

/** The body `POST /v2/deployments` takes. */
export interface DeploymentRecordBody {
	readonly stack: string
	readonly stage: string
	readonly environment?: string
	readonly release?: string
	readonly services?: ReadonlyArray<string>
	readonly outcome?: DeploymentOutcome
	readonly ci_url?: string
	readonly actor?: string
	readonly idempotency_key?: string
	readonly snapshot?: DeploymentSnapshot
}

export interface CiContext {
	readonly ciUrl?: string
	readonly actor?: string
	readonly release?: string
	readonly runKey?: string
}

/** What a CI run says about itself, from its standard variables. GitHub Actions first. */
export const ciContext = (env: Readonly<Record<string, string | undefined>>): CiContext => {
	const server = env.GITHUB_SERVER_URL
	const repo = env.GITHUB_REPOSITORY
	const run = env.GITHUB_RUN_ID
	const attempt = env.GITHUB_RUN_ATTEMPT ?? "1"
	const ci: Types.Mutable<CiContext> = {}
	if (server !== undefined && repo !== undefined && run !== undefined)
		ci.ciUrl = `${server}/${repo}/actions/runs/${run}/attempts/${attempt}`
	if (env.GITHUB_ACTOR !== undefined) ci.actor = env.GITHUB_ACTOR
	if (env.GITHUB_SHA !== undefined) ci.release = env.GITHUB_SHA
	if (run !== undefined) ci.runKey = `github:${repo ?? ""}:${run}:${attempt}`
	return ci
}

export interface DeploymentRecordInput {
	readonly stack: string
	readonly stage: string
	readonly outcome: DeploymentOutcome
	readonly snapshot: Option.Option<DeploymentSnapshot>
	/** Services named by hand; the snapshot's declared services are added to them. */
	readonly services: ReadonlyArray<string>
	readonly release: Option.Option<string>
	readonly environment: Option.Option<string>
	readonly idempotencyKey: Option.Option<string>
	readonly env: Readonly<Record<string, string | undefined>>
}

/** The record to send, with CI context filling what the caller left out. */
export const deploymentRecordBody = (input: DeploymentRecordInput): DeploymentRecordBody => {
	const ci = ciContext(input.env)
	const declared = Option.match(input.snapshot, {
		onNone: () => [],
		onSome: (s) => Arr.flatMap(s.resources, (r) => (r.service === undefined ? [] : [r.service])),
	})
	// The endpoint refuses more, which would drop the whole record, snapshot included.
	const services = Arr.take(Arr.dedupe([...input.services, ...declared]), DEPLOYMENT_MAX_SERVICES)
	const release = Option.orElse(input.release, () => Option.fromNullishOr(ci.release))
	const key = Option.orElse(input.idempotencyKey, () => Option.fromNullishOr(ci.runKey))
	const body: Types.Mutable<DeploymentRecordBody> = {
		stack: input.stack,
		stage: input.stage,
		outcome: input.outcome,
	}
	if (services.length > 0) body.services = services
	if (Option.isSome(release)) body.release = release.value
	if (Option.isSome(input.environment)) body.environment = input.environment.value
	if (ci.ciUrl !== undefined) body.ci_url = ci.ciUrl
	if (ci.actor !== undefined) body.actor = ci.actor
	// A failed attempt and its successful retry are different records.
	if (Option.isSome(key))
		body.idempotency_key = idempotencyKeyOf(key.value, input.stack, input.stage, input.outcome)
	if (Option.isSome(input.snapshot)) body.snapshot = input.snapshot.value
	return body
}
