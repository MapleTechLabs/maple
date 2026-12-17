import type { Access, Provision, Service, Site, Write } from "./effect-audit-scan.ts"

export type TableWriteClassification = "repository-violation" | "cross-domain-review" | "same-domain-review"

export type LinkKind = "direct" | "layer-provision" | "both"

export interface TableWriterEvidence {
	serviceId: string
	serviceName: string
	domain: string
	isRepository: boolean
	hasDirectWrite: boolean
	operations: string[]
	sources: ("orm" | "raw-sql")[]
	writes: Write[]
}

export interface MultiWriterTable {
	table: string
	classification: TableWriteClassification
	severity: "violation" | "review"
	domains: string[]
	writerCount: number
	writers: TableWriterEvidence[]
	unattributedWrites: Write[]
}

type Key = Service & { accesses: Access[]; provisions?: Provision[] }
type Finding = Site & { serviceId: string; rule: string; message: string }

interface Node extends Key {
	provisions: Provision[]
	domain: string
	callers: Map<string, Access>
	dependencies: Map<string, Access>
	layerCallers: Map<string, Provision>
	layerDependencies: Map<string, Provision>
	provisionOnlyCallers: Map<string, Provision>
	provisionOnlyDependencies: Map<string, Provision>
	writes: Write[]
	sharedTables: MultiWriterTable[]
	largest: Service["implementations"][number] | undefined
	issues: Finding[]
}

interface Link {
	source: Node
	target: Node
	kind: LinkKind
	site: Access | Provision
	sites: Access[]
	provisionSites: Provision[]
	cross: boolean
}

interface Index {
	services: Node[]
	byId: Map<string, Node>
	links: Link[]
	directLinkCount: number
	provisionOnlyLinkCount: number
	sharedTables: MultiWriterTable[]
	outgoing: Map<Node, Link[]>
	incoming: Map<Node, Link[]>
}

export interface GraphQuery {
	mode: "all" | "split" | "cross" | "issues" | "writes"
	focus?: string | undefined
	from?: string | undefined
	to?: string | undefined
	search?: string | undefined
	minDeps?: number | undefined
	minLines?: number | undefined
	limit?: number | undefined
}

export function serviceDomain(file: string): string
export function isRepositoryName(name: string): boolean
export function summarizeSharedTables(
	byId: Map<string, { id: string; name: string; file: string; domain: string }>,
	writes?: Write[],
): MultiWriterTable[]
export function indexGraph(raw: Key[], findings: Finding[], writes?: Write[]): Index
export function queryGraph(
	index: Index,
	query: GraphQuery,
): { results: Node[]; connections: Link[]; sharedTables: MultiWriterTable[]; total: number }
