// Shared by Node and the self-contained HTML report. Service identity is file#name,
// and repeated reads contribute sites to one directed dependency.
export function indexGraph(raw, findings) {
	const services = raw.map((s) => {
		const parts = s.file.split("/")
		const workspace = parts.slice(0, 2).join("/")
		const domain =
			workspace === "packages/backend"
				? "backend/" + (parts[3] === "services" ? parts[4] : parts[3])
				: workspace
		return {
			...s,
			domain,
			callers: new Map(),
			dependencies: new Map(),
			largest: s.implementations.toSorted((a, b) => b.lines - a.lines)[0],
			issues: findings.filter((f) => f.serviceId === s.id),
		}
	})
	const byId = new Map(services.map((s) => [s.id, s]))
	const links = []
	for (const source of services) {
		for (const [id, sites] of Map.groupBy(source.accesses, (a) => a.target)) {
			const target = byId.get(id)
			const site = sites[0]
			source.dependencies.set(id, site)
			target.callers.set(source.id, site)
			links.push({ source, target, site, sites, cross: source.domain !== target.domain })
		}
	}
	return {
		services,
		byId,
		links,
		outgoing: Map.groupBy(links, (e) => e.source),
		incoming: Map.groupBy(links, (e) => e.target),
	}
}

export function queryGraph(
	{ services, byId, links, outgoing },
	{ mode, focus, from, to, search = "", minDeps = 8, minLines = 900, limit },
) {
	if (focus) {
		const s = byId.get(focus)
		const ids = new Set([s.id, ...s.callers.keys(), ...s.dependencies.keys()])
		const connections = links.filter((e) => ids.has(e.source.id) && ids.has(e.target.id))
		return { results: [s], connections, total: 1 }
	}
	const term = search.trim().toLowerCase()
	const relevant = (e) => mode !== "cross" || (e.cross && (!to || e.target.domain === to))
	const candidates = []
	for (const s of services) {
		if (from && s.domain !== from) continue
		if (term && ![s.id, s.key, s.name].some((v) => v.toLowerCase().includes(term))) continue
		const lines = s.largest?.lines ?? 0
		if (mode === "split" && s.dependencies.size < minDeps && lines < minLines) continue
		if (mode === "issues" && !s.issues.length) continue
		const selected = (outgoing.get(s) || []).filter(relevant)
		if (mode === "cross" && !selected.length) continue
		const score =
			mode === "cross"
				? new Set(selected.map((e) => e.target.domain)).size
				: mode === "issues"
					? s.issues.length
					: s.dependencies.size
		candidates.push({ s, score, secondary: mode === "cross" ? selected.length : lines })
	}
	candidates.sort((a, b) => {
		if (a.score !== b.score) return b.score - a.score
		if (a.secondary !== b.secondary) return b.secondary - a.secondary
		return a.s.id.localeCompare(b.s.id)
	})
	const results = candidates.slice(0, limit).map(({ s }) => s)
	const roots = new Set(results)
	return {
		results,
		connections: links.filter((e) => roots.has(e.source) && relevant(e)),
		total: candidates.length,
	}
}
