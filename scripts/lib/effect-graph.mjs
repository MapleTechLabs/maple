// Shared by Node and the self-contained HTML report. Service identity is file#name,
// and repeated reads or layer provisions contribute sites to one directed link.

export function serviceDomain(file) {
	const parts = file.split("/")
	const workspace = parts.slice(0, 2).join("/")
	if (workspace === "packages/backend" || workspace.startsWith("packages/backend-")) {
		if (workspace === "packages/backend-platform") return "backend/platform"
		return "backend/" + (parts[3] === "services" ? parts[4] : parts[3])
	}
	return workspace
}

export function isRepositoryName(name) {
	return /(?:Repository|Repo|Store)$/.test(name)
}

const SEVERITY_RANK = {
	"repository-violation": 3,
	"cross-domain-review": 2,
	"same-domain-review": 1,
}

function summarizeSharedTables(byId, writes, writeSites) {
	const sitesByTable = Map.groupBy(writeSites, (site) => site.table)
	const ownedByTable = new Map()
	const unattributedByTable = new Map()
	for (const write of writes) {
		if (write.owner && byId.has(write.owner)) {
			const list = ownedByTable.get(write.table) || []
			list.push(write)
			ownedByTable.set(write.table, list)
		} else if (!write.owner) {
			const list = unattributedByTable.get(write.table) || []
			list.push(write)
			unattributedByTable.set(write.table, list)
		}
	}

	const sharedTables = []
	for (const [table, tableWrites] of ownedByTable) {
		const byOwner = Map.groupBy(tableWrites, (w) => w.owner)
		if (byOwner.size < 2) continue
		const writers = []
		for (const [serviceId, ownerWrites] of byOwner) {
			const service = byId.get(serviceId)
			const sorted = ownerWrites.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
			writers.push({
				serviceId,
				serviceName: service.name,
				domain: service.domain,
				isRepository: isRepositoryName(service.name),
				hasDirectWrite: sorted.some((w) => !w.helper),
				operations: [...new Set(sorted.map((w) => w.operation))].sort((a, b) => a.localeCompare(b)),
				sources: [...new Set(sorted.map((w) => w.source || "orm"))].sort((a, b) =>
					a.localeCompare(b),
				),
				writes: sorted,
			})
		}
		writers.sort((a, b) => {
			const directRepo =
				Number(b.isRepository && b.hasDirectWrite) - Number(a.isRepository && a.hasDirectWrite)
			if (directRepo !== 0) return directRepo
			const repo = Number(b.isRepository) - Number(a.isRepository)
			if (repo !== 0) return repo
			const domain = a.domain.localeCompare(b.domain)
			if (domain !== 0) return domain
			return a.serviceId.localeCompare(b.serviceId)
		})
		const domains = [...new Set(writers.map((w) => w.domain))].sort((a, b) => a.localeCompare(b))
		const directRepoWriters = writers.filter((w) => w.isRepository && w.hasDirectWrite)
		const hasRepositoryViolation = directRepoWriters.some((repo) => {
			const repoFile = byId.get(repo.serviceId).file
			return writers.some(
				(other) =>
					other.serviceId !== repo.serviceId &&
					other.writes.some((w) => !w.helper || w.file !== repoFile),
			)
		})
		const classification = hasRepositoryViolation
			? "repository-violation"
			: domains.length > 1
				? "cross-domain-review"
				: "same-domain-review"
		sharedTables.push({
			table,
			classification,
			severity: hasRepositoryViolation ? "violation" : "review",
			domains,
			writerCount: writers.length,
			siteCount: sitesByTable.get(table).length,
			writers,
			unattributedWrites: unattributedByTable.get(table) || [],
		})
	}

	sharedTables.sort((a, b) => {
		const rank = SEVERITY_RANK[b.classification] - SEVERITY_RANK[a.classification]
		if (rank !== 0) return rank
		const count = b.writerCount - a.writerCount
		if (count !== 0) return count
		return a.table.localeCompare(b.table)
	})
	return sharedTables
}

export function indexGraph(raw, findings, writes = []) {
	const services = raw.map((s) => ({
		...s,
		provisions: s.provisions || [],
		domain: serviceDomain(s.file),
		callers: new Map(),
		dependencies: new Map(),
		layerCallers: new Map(),
		layerDependencies: new Map(),
		provisionOnlyCallers: new Map(),
		provisionOnlyDependencies: new Map(),
		writes: [],
		sharedTables: [],
		largest: s.implementations.toSorted((a, b) => b.lines - a.lines)[0],
		issues: findings.filter((f) => f.serviceId === s.id),
	}))
	const byId = new Map(services.map((s) => [s.id, s]))

	for (const write of writes) {
		if (write.owner) {
			const owner = byId.get(write.owner)
			if (owner) owner.writes.push(write)
		}
	}

	// One helper can be reached from several services. Keep the original write
	// objects for navigation, but count the source operation only once.
	const bySite = Map.groupBy(writes, (w) =>
		JSON.stringify([w.file, w.line, w.offset, w.table, w.operation]),
	)
	const writeSites = Array.from(bySite.values(), (attributions) => ({ ...attributions[0], attributions }))
	const sharedTables = summarizeSharedTables(byId, writes, writeSites)
	for (const entry of sharedTables) {
		for (const writer of entry.writers) {
			const service = byId.get(writer.serviceId)
			if (service) service.sharedTables.push(entry)
		}
	}

	const links = []
	let directLinkCount = 0
	let provisionOnlyLinkCount = 0
	for (const source of services) {
		const directByTarget = Map.groupBy(source.accesses, (a) => a.target)
		const provByTarget = Map.groupBy(source.provisions, (p) => p.target)
		const targetIds = new Set([...directByTarget.keys(), ...provByTarget.keys()])
		for (const id of targetIds) {
			const target = byId.get(id)
			if (!target) continue
			const sites = directByTarget.get(id) || []
			const provisionSites = provByTarget.get(id) || []
			const hasDirect = sites.length > 0
			const hasProvision = provisionSites.length > 0
			const kind = hasDirect && hasProvision ? "both" : hasDirect ? "direct" : "layer-provision"
			if (hasDirect) {
				directLinkCount++
				source.dependencies.set(id, sites[0])
				target.callers.set(source.id, sites[0])
			} else {
				provisionOnlyLinkCount++
				source.provisionOnlyDependencies.set(id, provisionSites[0])
				target.provisionOnlyCallers.set(source.id, provisionSites[0])
			}
			if (hasProvision) {
				source.layerDependencies.set(id, provisionSites[0])
				target.layerCallers.set(source.id, provisionSites[0])
			}
			links.push({
				source,
				target,
				kind,
				site: sites[0] || provisionSites[0],
				sites,
				provisionSites,
				cross: source.domain !== target.domain,
			})
		}
	}
	return {
		services,
		byId,
		links,
		directLinkCount,
		provisionOnlyLinkCount,
		sharedTables,
		writeSites,
		outgoing: Map.groupBy(links, (e) => e.source),
		incoming: Map.groupBy(links, (e) => e.target),
	}
}

export function queryGraph(
	{ services, byId, links, outgoing, sharedTables },
	{ mode, focus, from, to, search = "", minDeps = 8, minLines = 900, limit },
) {
	if (focus) {
		const s = byId.get(focus)
		const ids = new Set([
			s.id,
			...s.callers.keys(),
			...s.dependencies.keys(),
			...s.layerCallers.keys(),
			...s.layerDependencies.keys(),
		])
		const connections = links.filter((e) => ids.has(e.source.id) && ids.has(e.target.id))
		return { results: [s], connections, sharedTables: s.sharedTables, total: 1 }
	}
	const term = search.trim().toLowerCase()
	const relevant = (e) => mode !== "cross" || (e.cross && (!to || e.target.domain === to))
	const candidates = []
	for (const s of services) {
		if (from && s.domain !== from) continue
		const matchesService = !term || [s.id, s.key, s.name].some((v) => v.toLowerCase().includes(term))
		const matchingTables =
			mode === "writes"
				? s.sharedTables.filter((t) => matchesService || t.table.toLowerCase().includes(term))
				: s.sharedTables
		if (mode === "writes") {
			if (!matchingTables.length) continue
		} else if (!matchesService) {
			continue
		}
		const lines = s.largest?.lines ?? 0
		if (mode === "split" && s.dependencies.size < minDeps && lines < minLines) continue
		if (mode === "issues" && !s.issues.length) continue
		const selected = (outgoing.get(s) || []).filter(relevant)
		if (mode === "cross" && !selected.length) continue
		let score
		let secondary
		if (mode === "cross") {
			score = new Set(selected.map((e) => e.target.domain)).size
			secondary = selected.length
		} else if (mode === "issues") {
			score = s.issues.length
			secondary = lines
		} else if (mode === "writes") {
			score = Math.max(...matchingTables.map((t) => SEVERITY_RANK[t.classification]))
			secondary = matchingTables.length * 1000 + s.writes.length
		} else {
			score = s.dependencies.size
			secondary = lines
		}
		candidates.push({ s, score, secondary })
	}
	candidates.sort((a, b) => {
		if (a.score !== b.score) return b.score - a.score
		if (a.secondary !== b.secondary) return b.secondary - a.secondary
		return a.s.id.localeCompare(b.s.id)
	})
	const results = candidates.slice(0, limit).map(({ s }) => s)
	const roots = new Set(results)
	if (mode === "writes") {
		const matchedTables = sharedTables.filter((t) =>
			t.writers.some((w) => {
				const s = byId.get(w.serviceId)
				if (!s || !roots.has(s)) return false
				if (!term) return true
				const matchesService = [s.id, s.key, s.name].some((v) => v.toLowerCase().includes(term))
				return matchesService || t.table.toLowerCase().includes(term)
			}),
		)
		const coWriters = new Set(results)
		for (const t of matchedTables) {
			for (const w of t.writers) {
				const node = byId.get(w.serviceId)
				if (node) coWriters.add(node)
			}
		}
		const connections = links.filter((e) => coWriters.has(e.source) && coWriters.has(e.target))
		return {
			results,
			connections,
			sharedTables: matchedTables,
			total: candidates.length,
		}
	}
	return {
		results,
		connections: links.filter((e) => roots.has(e.source) && relevant(e)),
		sharedTables: [],
		total: candidates.length,
	}
}
