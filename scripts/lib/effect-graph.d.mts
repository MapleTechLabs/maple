import type { Access, Service, Site } from "./effect-audit-scan.ts"

type Key = Service & { accesses: Access[] }
type Finding = Site & { serviceId: string; rule: string; message: string }
interface Node extends Key {
	domain: string
	callers: Map<string, Access>
	dependencies: Map<string, Access>
	largest: Service["implementations"][number] | undefined
	issues: Finding[]
}
interface Link {
	source: Node
	target: Node
	site: Access
	sites: Access[]
	cross: boolean
}
interface Index {
	services: Node[]
	byId: Map<string, Node>
	links: Link[]
	outgoing: Map<Node, Link[]>
	incoming: Map<Node, Link[]>
}
export interface GraphQuery {
	mode: "all" | "split" | "cross" | "issues"
	focus?: string | undefined
	from?: string | undefined
	to?: string | undefined
	search?: string | undefined
	minDeps?: number | undefined
	minLines?: number | undefined
	limit?: number | undefined
}
export function indexGraph(raw: Key[], findings: Finding[]): Index
export function queryGraph(
	index: Index,
	query: GraphQuery,
): { results: Node[]; connections: Link[]; total: number }
