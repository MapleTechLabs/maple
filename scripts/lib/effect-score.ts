import { Number as Num, Result, Schema } from "effect"
import type { Access, Provision, Service, Site, Write } from "./effect-audit-scan.ts"
import { indexGraph, isRepositoryName, serviceDomain, type MultiWriterTable } from "./effect-graph.mjs"

export const SCORE_POLICY = {
	schemaVersion: 1,
	hardWeights: {
		cycle: 25,
		"shared-write": 20,
		"repository-dependency": 15,
		"direct-storage": 10,
		split: 12,
		other: 10,
	},
	advisoryCaps: {
		directCrossDomainWrites: 45,
		serviceHotspots: 35,
		crossDomainCoupling: 20,
	},
	thresholds: {
		exploratoryMinDeps: 8,
		exploratoryMinLines: 900,
		nearCliffLines: 950,
		broadCrossDomainMinDomains: 4,
		stopMinAdvisoryScore: 85,
		continueMaxAdvisoryScore: 59,
		lowConfidenceMinWriteAttributionRate: 0.75,
		mediumConfidenceMinWriteAttributionRate: 0.92,
		mediumConfidenceMaxUnattributedWrites: 25,
		mediumConfidenceMaxProvisionOnlyShare: 0.4,
	},
} as const

export type HardRule = keyof typeof SCORE_POLICY.hardWeights
export type ActionSignal = "continue" | "review" | "stop"
export type ConfidenceLevel = "high" | "medium" | "low"
export type ReasonTier = "hard" | "advisory" | "coverage"
export type ReasonPriority = "critical" | "high" | "medium" | "low"
export type ComparisonVerdict = "improved" | "mixed" | "unchanged" | "regressed"

export type ReasonCategory =
	| "cycle"
	| "shared-write"
	| "repository-dependency"
	| "direct-storage"
	| "strict-split"
	| "other-hard-rule"
	| "direct-cross-domain-write"
	| "service-hotspot"
	| "cross-domain-coupling"
	| "scan-coverage"

export interface ScoreFindingInput extends Site {
	readonly rule: string
	readonly message: string
	readonly serviceId?: string | undefined
	readonly targetServiceId?: string | undefined
	readonly cycleServiceIds?: ReadonlyArray<string> | undefined
}

export interface ScoreAuditInput {
	readonly files: number
	readonly services: ReadonlyArray<
		Service & {
			readonly accesses: ReadonlyArray<Access>
			readonly provisions?: ReadonlyArray<Provision> | undefined
		}
	>
	readonly consumers?: ReadonlyArray<Access> | undefined
	readonly writes: ReadonlyArray<Write>
	readonly findings: ReadonlyArray<ScoreFindingInput>
	readonly limitations: {
		readonly helperWriteMaxDepth: number
		readonly unattributedWrites: number
		readonly notes: ReadonlyArray<string>
	}
}

export interface HardFindingSnapshot {
	readonly fingerprint: string
	readonly rule: HardRule
	readonly rawRule: string
	readonly serviceId: string | null
	readonly file: string
	readonly line: number
	readonly subject: string
	readonly message: string
}

export interface ReasonEvidence {
	readonly file?: string | undefined
	readonly line?: number | undefined
	readonly serviceId?: string | undefined
	readonly table?: string | undefined
	readonly domains?: ReadonlyArray<string> | undefined
	readonly sites?: ReadonlyArray<string> | undefined
	readonly followUpCommand: string
}

export interface ScoreReason {
	readonly id: string
	readonly tier: ReasonTier
	readonly category: ReasonCategory
	readonly priority: ReasonPriority
	readonly points: number
	readonly subject: string
	readonly summary: string
	readonly guidance: string
	readonly evidence: ReasonEvidence
}

export interface StoppingRuleCheck {
	readonly id:
		| "hard-guardrails"
		| "advisory-threshold"
		| "high-priority-advisory"
		| "scan-confidence"
		| "unscored-offenders"
	readonly label: string
	readonly passed: boolean
	readonly actual: string
	readonly target: string
}

export interface DirectCrossDomainTableSummary {
	readonly table: string
	readonly directDomains: ReadonlyArray<string>
	readonly directWriters: ReadonlyArray<{
		readonly serviceId: string
		readonly serviceName: string
		readonly domain: string
		readonly usesRawSql: boolean
		readonly site: string
	}>
	readonly totalWriters: number
	readonly penalty: number
	readonly priority: ReasonPriority
}

export interface ServiceHotspotSummary {
	readonly id: string
	readonly name: string
	readonly domain: string
	readonly file: string
	readonly line: number
	readonly directDeps: number
	readonly provisionOnlyDeps: number
	readonly lines: number
	readonly callers: number
	readonly directWrites: number
	readonly writes: number
	readonly crossBusinessDomains: ReadonlyArray<string>
	readonly crossDomainSharedTables: number
	readonly penalty: number
	readonly priority: ReasonPriority
	readonly kind: "near-cliff-size" | "broad-fanout" | "combined"
}

export interface RetainedCoordinatorSummary {
	readonly id: string
	readonly name: string
	readonly domain: string
	readonly directDeps: number
	readonly provisionOnlyDeps: number
	readonly lines: number
	readonly directWrites: number
	readonly writes: number
	readonly crossBusinessDomains: ReadonlyArray<string>
	readonly reason: string
}

export interface CrossDomainSprawlSummary {
	readonly id: string
	readonly name: string
	readonly domain: string
	readonly file: string
	readonly line: number
	readonly directDeps: number
	readonly provisionOnlyDeps: number
	readonly lines: number
	readonly directWrites: number
	readonly writes: number
	readonly crossBusinessDomains: ReadonlyArray<string>
	readonly penalty: number
	readonly priority: ReasonPriority
}

export interface UnattributedWriteSite {
	readonly table: string
	readonly operation: string
	readonly source: "orm" | "raw-sql"
	readonly file: string
	readonly line: number
	readonly touchesRepositoryTable: boolean
}

export interface TrackedServiceSnapshot {
	readonly id: string
	readonly key?: string | undefined
	readonly name: string
	readonly domain: string
	readonly file: string
	readonly directDeps: number
	readonly provisionOnlyDeps: number
	readonly directTargets: ReadonlyArray<string>
	readonly provisionOnlyTargets: ReadonlyArray<string>
	readonly lines: number
	readonly directWrites: number
	readonly writes: number
}

export interface ComparisonItem {
	readonly axis: "hard" | "advisory" | "coverage" | "anti-gaming"
	readonly kind: string
	readonly subject: string
	readonly detail: string
}

export interface ScoreComparison {
	readonly baselinePath: string
	readonly verdict: ComparisonVerdict
	readonly summary: string
	readonly deltas: {
		readonly overall: number
		readonly hard: number
		readonly advisory: number
		readonly hardViolations: number
		readonly directCrossDomainTables: number
		readonly serviceHotspots: number
		readonly crossDomainSprawl: number
		readonly crossDomainNonInfraLinks: number
		readonly bidirectionalDomainPairs: number
		readonly unattributedWrites: number
		readonly provisionOnlyLinks: number
	}
	readonly confidenceChange: {
		readonly before: ConfidenceLevel
		readonly after: ConfidenceLevel
	}
	readonly improvements: ReadonlyArray<ComparisonItem>
	readonly regressions: ReadonlyArray<ComparisonItem>
	readonly notes: ReadonlyArray<ComparisonItem>
}

export interface ScoreReport {
	readonly schemaVersion: number
	readonly action: ActionSignal
	readonly headline: string
	readonly scores: {
		readonly overall: number
		readonly hard: number
		readonly advisory: number
	}
	readonly stoppingRule: {
		readonly canAutoStop: boolean
		readonly summary: string
		readonly checks: ReadonlyArray<StoppingRuleCheck>
	}
	readonly hard: {
		readonly score: number
		readonly passed: boolean
		readonly violationCount: number
		readonly boundaryViolationCount: number
		readonly strictSplitCount: number
		readonly strictSplitServiceIds: ReadonlyArray<string>
		readonly rawPenalty: number
		readonly byRule: Record<HardRule, number>
		readonly findings: ReadonlyArray<HardFindingSnapshot>
	}
	readonly advisory: {
		readonly score: number
		readonly totalPenalty: number
		readonly highPriorityCount: number
		readonly categories: {
			readonly directCrossDomainWrites: {
				readonly count: number
				readonly rawPenalty: number
				readonly cappedPenalty: number
				readonly cap: number
			}
			readonly serviceHotspots: {
				readonly count: number
				readonly rawPenalty: number
				readonly cappedPenalty: number
				readonly cap: number
			}
			readonly crossDomainCoupling: {
				readonly count: number
				readonly rawPenalty: number
				readonly cappedPenalty: number
				readonly cap: number
			}
		}
		readonly signals: {
			readonly directCrossDomainTables: ReadonlyArray<DirectCrossDomainTableSummary>
			readonly serviceHotspots: ReadonlyArray<ServiceHotspotSummary>
			readonly crossDomainSprawl: ReadonlyArray<CrossDomainSprawlSummary>
		}
		readonly context: {
			readonly sameDomainSharedTables: number
			readonly helperMediatedCrossDomainTables: number
			readonly retainedCoordinators: ReadonlyArray<RetainedCoordinatorSummary>
			readonly crossDomainNonInfraLinks: number
			readonly bidirectionalDomainPairs: number
		}
	}
	readonly coverage: {
		readonly confidence: ConfidenceLevel
		readonly files: number
		readonly services: number
		readonly directLinks: number
		readonly provisionOnlyLinks: number
		readonly provisionOnlyShare: number
		readonly totalWrites: number
		readonly attributedWrites: number
		readonly unattributedWrites: number
		readonly writeAttributionRate: number
		readonly unattributedWritesOnRepoTables: number
		readonly servicesWithoutImplementation: number
		readonly unattributedSample: ReadonlyArray<UnattributedWriteSite>
		readonly topLayerWiringHubs: ReadonlyArray<{
			readonly id: string
			readonly name: string
			readonly domain: string
			readonly directDeps: number
			readonly provisionOnlyDeps: number
		}>
		readonly notes: ReadonlyArray<string>
	}
	readonly totalReasons: number
	readonly reasons: ReadonlyArray<ScoreReason>
	readonly trackedServices: ReadonlyArray<TrackedServiceSnapshot>
	readonly comparison?: ScoreComparison | undefined
}

const TIER_RANK = {
	hard: 3,
	advisory: 2,
	coverage: 1,
} satisfies Record<ReasonTier, number>

const PRIORITY_RANK = {
	critical: 4,
	high: 3,
	medium: 2,
	low: 1,
} satisfies Record<ReasonPriority, number>

const CONFIDENCE_RANK = {
	high: 3,
	medium: 2,
	low: 1,
} satisfies Record<ConfidenceLevel, number>

const location = (site: Site) => `${site.file}:${site.line}`

function shellQuote(arg: string): string {
	return /^[A-Za-z0-9_./:#-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`
}

function isInfrastructureDomain(domain: string): boolean {
	return domain === "backend/platform" || domain.startsWith("lib/")
}

function classifyHardRule(rule: string): HardRule {
	if (
		rule === "cycle" ||
		rule === "shared-write" ||
		rule === "repository-dependency" ||
		rule === "direct-storage" ||
		rule === "split"
	) {
		return rule
	}
	return "other"
}

function firstNonZero(...deltas: ReadonlyArray<number>): number {
	for (const delta of deltas) {
		if (delta !== 0) return delta
	}
	return 0
}

function roundRatio(numerator: number, denominator: number): number {
	if (denominator <= 0) return 1
	return Num.round(Num.divideUnsafe(numerator, denominator), 3)
}

function roundShare(numerator: number, denominator: number): number {
	if (denominator <= 0) return 0
	return Num.round(Num.divideUnsafe(numerator, denominator), 3)
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : pluralForm}`
}

function formatPercent(ratio: number): string {
	return `${Num.multiply(ratio, 100).toFixed(1)}%`
}

function hardPriority(rule: HardRule): ReasonPriority {
	switch (rule) {
		case "cycle":
		case "shared-write":
			return "critical"
		case "repository-dependency":
		case "direct-storage":
		case "split":
		case "other":
			return "high"
	}
}

function hardCategory(rule: HardRule): ReasonCategory {
	switch (rule) {
		case "split":
			return "strict-split"
		case "other":
			return "other-hard-rule"
		case "cycle":
		case "shared-write":
		case "repository-dependency":
		case "direct-storage":
			return rule
	}
}

function hardGuidance(rule: HardRule, subject: string): string {
	switch (rule) {
		case "cycle":
			return "Break the dependency cycle by extracting shared data/logic into a lower-level service or inverting the dependency."
		case "shared-write":
			return "Route mutations through the owning Repository/Store or an explicit transactional helper in the repository's file."
		case "repository-dependency":
			return `Invert the dependency so the service calls ${subject} rather than the repository depending on a service.`
		case "direct-storage":
			return "Move storage access behind a domain service instead of querying Database or repositories directly in routes/handlers/MCP."
		case "split":
			return `Inspect ${subject} for separable responsibilities (for example, runtime vs administration or narrow read contracts) before splitting.`
		case "other":
			return `Inspect ${subject} and resolve this strict audit finding before stopping.`
	}
}

function normalizeFindingMessage(message: string): string {
	return message.replace(/:\d+\b/g, "")
}

function canonicalCycleIdentity(ids: ReadonlyArray<string>): string | null {
	if (ids.length === 0) return null
	const ring =
		ids.length > 1 && ids[0] === ids[Num.subtract(ids.length, 1)]
			? ids.slice(0, Num.subtract(ids.length, 1))
			: [...ids]
	if (ring.length === 0) return null
	let minIdx = 0
	for (const [i, candidate] of ring.entries()) {
		const best = ring[minIdx]
		if (best !== undefined && candidate.localeCompare(best) < 0) {
			minIdx = i
		}
	}
	const rotated = [...ring.slice(minIdx), ...ring.slice(0, minIdx)]
	return `cycle:${rotated.join("->")}`
}

function findingBaseIdentity(
	rawRule: string,
	serviceId: string | null,
	targetServiceId: string | null,
	cycleServiceIds: ReadonlyArray<string> | undefined,
	file: string,
	message: string,
): string {
	// Strict-split identity is tied to the service itself so shrinking 1,150 -> 1,050 lines
	// does not report a resolved finding plus a brand-new hard regression.
	if (rawRule === "split") {
		return `split:${serviceId ?? file}`
	}
	// Cycle identity uses the canonically rotated qualified service IDs along the cycle
	// so replacing a node with a same-named declaration in another file is detected.
	if (rawRule === "cycle" && cycleServiceIds !== undefined && cycleServiceIds.length > 0) {
		const canonical = canonicalCycleIdentity(cycleServiceIds)
		if (canonical !== null) return canonical
	}
	// Shared-write identity is tied to the structured boundary (writer, table, qualified repository owner)
	// so changing update -> delete on the same table stays stable while changing repository owner is caught.
	if (rawRule === "shared-write") {
		const match = message.match(/^.+? calls .+ on (\S+?)(?: via .+)?\. (\S+) also writes it at /)
		if (match?.[1] !== undefined && match[2] !== undefined) {
			return `shared-write:${serviceId ?? file}:${match[1]}:${targetServiceId ?? match[2]}`
		}
	}
	// Repository-dependency identity includes the qualified dependency target ID so switching
	// between two same-named services in different files is detected as a new violation.
	if (rawRule === "repository-dependency" && targetServiceId !== null) {
		return `repository-dependency:${serviceId ?? file}:${targetServiceId}`
	}
	// Include both serviceId and access file so moving a direct-storage read between route files
	// produces a distinct identity, while stripping line numbers avoids false diffs on line shifts.
	return `${rawRule}:${serviceId ?? ""}:${file}:${normalizeFindingMessage(message)}`
}

function compareReasons(a: ScoreReason, b: ScoreReason): number {
	return firstNonZero(
		Num.subtract(TIER_RANK[b.tier], TIER_RANK[a.tier]),
		Num.subtract(PRIORITY_RANK[b.priority], PRIORITY_RANK[a.priority]),
		Num.subtract(b.points, a.points),
		a.subject.localeCompare(b.subject),
		a.id.localeCompare(b.id),
	)
}

function countBidirectionalDomainPairs(
	links: ReadonlyArray<{
		readonly kind: string
		readonly cross: boolean
		readonly source: { readonly domain: string }
		readonly target: { readonly domain: string }
	}>,
): number {
	const directed = new Set<string>()
	for (const link of links) {
		if (link.kind === "layer-provision" || !link.cross) continue
		if (isInfrastructureDomain(link.source.domain) || isInfrastructureDomain(link.target.domain)) continue
		directed.add(`${link.source.domain}=>${link.target.domain}`)
	}
	const pairs = new Set<string>()
	for (const entry of directed) {
		const [from, to] = entry.split("=>")
		if (from !== undefined && to !== undefined && directed.has(`${to}=>${from}`)) {
			const key = from.localeCompare(to) <= 0 ? `${from}<->${to}` : `${to}<->${from}`
			pairs.add(key)
		}
	}
	return pairs.size
}

/**
 * Only treat a cross-domain write as helper-mediated when the helper mutation site is shared by
 * at least two services writing the table, or lives in an owner domain (a distinct domain that
 * has its own in-domain writes to the table, directly or via domain-local helpers). Moving an
 * unmediated write into a private helper in the caller's own domain or an unrelated third domain
 * still counts as an unmediated write.
 */
function summarizeUnmediatedCrossDomainTable(table: MultiWriterTable): DirectCrossDomainTableSummary | null {
	if (table.classification !== "cross-domain-review") return null

	const helperMutationKey = (write: Write): string =>
		`${write.file}:${write.line}:${write.offset ?? ""}:${write.helper ?? ""}:${write.operation}`

	const helperMutationUsers = new Map<string, Set<string>>()
	const ownerDomains = new Set<string>()
	for (const writer of table.writers) {
		for (const write of writer.writes) {
			if (!write.helper || serviceDomain(write.file) === writer.domain) {
				ownerDomains.add(writer.domain)
			}
			if (!write.helper) continue
			const key = helperMutationKey(write)
			const users = helperMutationUsers.get(key) ?? new Set<string>()
			users.add(writer.serviceId)
			helperMutationUsers.set(key, users)
		}
	}

	const isUnmediatedWrite = (writerDomain: string, write: Write): boolean => {
		if (!write.helper) return true
		const helperDomain = serviceDomain(write.file)
		const sharedAcrossWriters = (helperMutationUsers.get(helperMutationKey(write))?.size ?? 0) >= 2
		const mediatedByOwnerDomain = helperDomain !== writerDomain && ownerDomains.has(helperDomain)
		return !sharedAcrossWriters && !mediatedByOwnerDomain
	}

	const unmediatedWriters = table.writers.filter((writer) =>
		writer.writes.some((write) => isUnmediatedWrite(writer.domain, write)),
	)
	const directDomains = [...new Set(unmediatedWriters.map((writer) => writer.domain))].sort((a, b) =>
		a.localeCompare(b),
	)
	if (directDomains.length < 2) return null

	const writerEntries = unmediatedWriters
		.map((writer) => {
			const unmediated = writer.writes.filter((write) => isUnmediatedWrite(writer.domain, write))
			const firstWrite = unmediated.find((w) => !w.helper) ?? unmediated[0] ?? writer.writes[0]
			const usesRawSql = unmediated.some((w) => w.source === "raw-sql")
			const helperNote = firstWrite?.helper ? ` via ${firstWrite.helper}` : ""
			return {
				serviceId: writer.serviceId,
				serviceName: writer.serviceName,
				domain: writer.domain,
				usesRawSql,
				site: firstWrite
					? `${firstWrite.operation} ${location(firstWrite)}${helperNote}`
					: writer.serviceId,
			}
		})
		.sort((a, b) =>
			firstNonZero(a.domain.localeCompare(b.domain), a.serviceId.localeCompare(b.serviceId)),
		)

	const hasDirectRawSql = writerEntries.some((w) => w.usesRawSql)
	const rawPenalty = Num.sumAll([
		Num.subtract(directDomains.length, 1),
		writerEntries.length >= 3 ? 1 : 0,
		hasDirectRawSql ? 1 : 0,
	])
	const penalty = Num.min(4, rawPenalty)
	const priority: ReasonPriority =
		directDomains.length >= 3 || writerEntries.length >= 4
			? "high"
			: writerEntries.length >= 3 || hasDirectRawSql
				? "medium"
				: "low"

	return {
		table: table.table,
		directDomains,
		directWriters: writerEntries,
		totalWriters: table.writerCount,
		penalty,
		priority,
	}
}

function resolveFindingServiceId(
	finding: ScoreFindingInput,
	index: ReturnType<typeof indexGraph>,
	writes: ReadonlyArray<Write>,
	consumers: ReadonlyArray<Access>,
): string | null {
	if (finding.serviceId !== undefined && index.byId.has(finding.serviceId)) {
		return finding.serviceId
	}

	if (finding.rule === "split") {
		const exactImpl = index.services.find((service) =>
			service.implementations.some((impl) => impl.file === finding.file && impl.line === finding.line),
		)
		if (exactImpl) return exactImpl.id
		const byName = index.services.filter(
			(service) =>
				finding.message.startsWith(`${service.name} `) ||
				finding.message.startsWith(`${service.name}—`),
		)
		if (byName.length === 1 && byName[0]) return byName[0].id
		const sameFile = byName.find((service) => service.file === finding.file)
		if (sameFile) return sameFile.id
	}

	if (finding.rule === "repository-dependency" || finding.rule === "cycle") {
		const byAccess = index.services.find((service) =>
			service.accesses.some((access) => access.file === finding.file && access.line === finding.line),
		)
		if (byAccess) return byAccess.id
	}

	if (finding.rule === "shared-write") {
		const byWrite = writes.find(
			(write) =>
				write.owner !== undefined &&
				write.file === finding.file &&
				write.line === finding.line &&
				index.byId.has(write.owner),
		)
		if (byWrite?.owner !== undefined) return byWrite.owner
	}

	if (finding.rule === "direct-storage") {
		const match = finding.message.match(/^Handler accesses (\S+) via (\S+)\./)
		const targetName = match?.[1]
		const via = match?.[2]
		const exactConsumer = consumers.find(
			(consumer) =>
				consumer.file === finding.file &&
				consumer.line === finding.line &&
				(via === undefined || consumer.via === via) &&
				(targetName === undefined || index.byId.get(consumer.target)?.name === targetName) &&
				index.byId.has(consumer.target),
		)
		if (exactConsumer) return exactConsumer.target
		if (targetName !== undefined) {
			const matching = index.services.filter((service) => service.name === targetName)
			if (matching.length === 1 && matching[0]) return matching[0].id
		}
	}

	const sameFileServices = index.services.filter((service) => service.file === finding.file)
	if (sameFileServices.length === 1 && sameFileServices[0]) return sameFileServices[0].id
	return finding.serviceId ?? null
}

function resolveFindingTargetId(
	finding: ScoreFindingInput,
	serviceId: string | null,
	index: ReturnType<typeof indexGraph>,
	writes: ReadonlyArray<Write>,
	consumedRepoAccesses: Map<string, number>,
): string | null {
	if (finding.targetServiceId !== undefined && index.byId.has(finding.targetServiceId)) {
		return finding.targetServiceId
	}

	if (finding.rule === "shared-write") {
		const match = finding.message.match(
			/^.+? calls .+ on (\S+?)(?: via .+)?\. (\S+) also writes it at (.+):(\d+)\.$/,
		)
		const table = match?.[1]
		const repoName = match?.[2]
		const repoFile = match?.[3]
		if (table !== undefined) {
			const exactOwner = writes.find(
				(write) =>
					write.table === table &&
					write.owner !== undefined &&
					!write.helper &&
					isRepositoryName(index.byId.get(write.owner)?.name ?? "") &&
					(repoName === undefined || index.byId.get(write.owner)?.name === repoName) &&
					(repoFile === undefined || write.file === repoFile),
			)
			if (exactOwner?.owner !== undefined) return exactOwner.owner
			const tableOwner = writes.find(
				(write) =>
					write.table === table &&
					write.owner !== undefined &&
					!write.helper &&
					isRepositoryName(index.byId.get(write.owner)?.name ?? ""),
			)
			if (tableOwner?.owner !== undefined) return tableOwner.owner
		}
	}

	if (finding.rule === "repository-dependency") {
		const match = finding.message.match(/^.+? depends on (\S+)\./)
		const targetName = match?.[1]
		const source = serviceId !== null ? index.byId.get(serviceId) : undefined
		if (source) {
			const matchingAccessTargets = [
				...new Set(
					source.accesses
						.filter(
							(access) =>
								access.file === finding.file &&
								access.line === finding.line &&
								(targetName === undefined ||
									index.byId.get(access.target)?.name === targetName) &&
								index.byId.has(access.target),
						)
						.map((access) => access.target),
				),
			].sort((a, b) => a.localeCompare(b))
			if (matchingAccessTargets.length > 0) {
				const groupKey = `${source.id}|${finding.file}|${finding.line}|${targetName ?? ""}`
				const nextIdx = consumedRepoAccesses.get(groupKey) ?? 0
				consumedRepoAccesses.set(groupKey, Num.increment(nextIdx))
				const picked = matchingAccessTargets[nextIdx] ?? matchingAccessTargets[0]
				if (picked !== undefined) return picked
			}
			if (targetName !== undefined) {
				const matchingTargets = [...source.dependencies.keys()].filter(
					(targetId) => index.byId.get(targetId)?.name === targetName,
				)
				if (matchingTargets.length === 1 && matchingTargets[0] !== undefined) {
					return matchingTargets[0]
				}
			}
		}
	}

	return finding.targetServiceId ?? null
}

function resolveCycleServiceIds(
	finding: ScoreFindingInput,
	serviceId: string | null,
	index: ReturnType<typeof indexGraph>,
): ReadonlyArray<string> | undefined {
	if (finding.cycleServiceIds !== undefined && finding.cycleServiceIds.length > 0) {
		return finding.cycleServiceIds
	}
	if (finding.rule !== "cycle" || serviceId === null) return undefined
	const closingNode = index.byId.get(serviceId)
	if (!closingNode) return undefined
	const names = finding.message.split(" → ")
	if (names.length < 2) return undefined
	const ringNames =
		names.length > 1 && names[0] === names[Num.subtract(names.length, 1)]
			? names.slice(0, Num.subtract(names.length, 1))
			: names
	if (ringNames.length === 1) {
		return [closingNode.id]
	}
	const startName = ringNames[0]
	if (startName === undefined) return undefined
	const startCandidates = [
		...new Set(
			closingNode.accesses
				.filter(
					(access) =>
						access.file === finding.file &&
						access.line === finding.line &&
						index.byId.get(access.target)?.name === startName &&
						index.byId.has(access.target),
				)
				.map((access) => access.target),
		),
	].sort((a, b) => a.localeCompare(b))
	const fallbackStarts =
		startCandidates.length > 0
			? startCandidates
			: [...closingNode.dependencies.keys()]
					.filter((targetId) => index.byId.get(targetId)?.name === startName)
					.sort((a, b) => a.localeCompare(b))

	const lastIndex = Num.subtract(ringNames.length, 1)
	const walk = (currId: string, step: number, path: string[], visited: Set<string>): string[] | null => {
		if (step === lastIndex) {
			return currId === closingNode.id ? path : null
		}
		const nextName = ringNames[Num.increment(step)]
		const node = index.byId.get(currId)
		if (!node || nextName === undefined) return null
		const nextTargets = [...node.dependencies.keys()]
			.filter((targetId) => index.byId.get(targetId)?.name === nextName)
			.sort((a, b) => a.localeCompare(b))
		for (const nextId of nextTargets) {
			if (visited.has(nextId)) continue
			visited.add(nextId)
			path.push(nextId)
			const found = walk(nextId, Num.increment(step), path, visited)
			if (found !== null) return found
			path.pop()
			visited.delete(nextId)
		}
		return null
	}

	for (const startId of fallbackStarts) {
		const found = walk(startId, 0, [startId], new Set([startId]))
		if (found !== null) return found
	}
	return undefined
}

export function scoreAudit(
	input: ScoreAuditInput,
	options?: { readonly limit?: number | undefined; readonly snapshot?: string | undefined },
): ScoreReport {
	const inspect =
		options?.snapshot === undefined
			? "bun run audit:effect"
			: `bun run audit:effect --snapshot ${shellQuote(options.snapshot)}`
	// Build the base graph first so findings from raw `--json` reports (which omit `serviceId`)
	// can resolve their owning service IDs deterministically before scoring.
	const rawIndex = indexGraph(
		input.services.map((service) => ({
			...service,
			accesses: [...service.accesses],
			provisions: service.provisions ? [...service.provisions] : [],
		})),
		[],
		[...input.writes],
	)

	const consumers = input.consumers ?? []
	const consumedRepoAccesses = new Map<string, number>()
	const resolvedFindings = input.findings
		.map((finding) => {
			const serviceId = resolveFindingServiceId(finding, rawIndex, input.writes, consumers)
			const targetServiceId = resolveFindingTargetId(
				finding,
				serviceId,
				rawIndex,
				input.writes,
				consumedRepoAccesses,
			)
			const cycleServiceIds = resolveCycleServiceIds(finding, serviceId, rawIndex)
			return {
				...finding,
				serviceId,
				baseId: findingBaseIdentity(
					finding.rule,
					serviceId,
					targetServiceId,
					cycleServiceIds,
					finding.file,
					finding.message,
				),
			}
		})
		.sort((a, b) =>
			firstNonZero(
				a.baseId.localeCompare(b.baseId),
				a.file.localeCompare(b.file),
				Num.subtract(a.line, b.line),
			),
		)

	// 1. Hard guardrails: strictly derived from the audit's strict findings.
	const byRule = {
		cycle: 0,
		"shared-write": 0,
		"repository-dependency": 0,
		"direct-storage": 0,
		split: 0,
		other: 0,
	} satisfies Record<HardRule, number>
	const strictSplitServiceIds = new Set<string>()
	const hardFindings: HardFindingSnapshot[] = []
	const baseIdCounts = new Map<string, number>()
	let hardRawPenalty = 0
	const reasons: ScoreReason[] = []

	for (const finding of resolvedFindings) {
		const rule = classifyHardRule(finding.rule)
		const weight = SCORE_POLICY.hardWeights[rule]
		byRule[rule] = Num.increment(byRule[rule])
		hardRawPenalty = Num.sum(hardRawPenalty, weight)
		if (rule === "split" && finding.serviceId !== null) {
			strictSplitServiceIds.add(finding.serviceId)
		}
		const resolvedService = finding.serviceId !== null ? rawIndex.byId.get(finding.serviceId) : undefined
		const subject = resolvedService?.name ?? finding.serviceId ?? location(finding)
		const occurrence = Num.increment(baseIdCounts.get(finding.baseId) ?? 0)
		baseIdCounts.set(finding.baseId, occurrence)
		const fingerprint = occurrence === 1 ? finding.baseId : `${finding.baseId}#${occurrence}`
		hardFindings.push({
			fingerprint,
			rule,
			rawRule: finding.rule,
			serviceId: finding.serviceId,
			file: finding.file,
			line: finding.line,
			subject,
			message: finding.message,
		})
		const followUpCommand =
			rule === "direct-storage"
				? `${inspect} --graph issues`
				: resolvedService
					? `${inspect} --focus ${shellQuote(resolvedService.id)}`
					: `${inspect} --graph issues`
		reasons.push({
			id: `hard:${finding.rule}:${finding.serviceId ?? finding.file}:${finding.line}`,
			tier: "hard",
			category: hardCategory(rule),
			priority: hardPriority(rule),
			points: weight,
			subject,
			summary: `[${finding.rule}] ${finding.message}`,
			guidance: hardGuidance(rule, subject),
			evidence: {
				file: finding.file,
				line: finding.line,
				...(finding.serviceId !== null ? { serviceId: finding.serviceId } : undefined),
				sites: [location(finding)],
				followUpCommand,
			},
		})
	}

	hardFindings.sort((a, b) =>
		firstNonZero(
			a.fingerprint.localeCompare(b.fingerprint),
			a.file.localeCompare(b.file),
			Num.subtract(a.line, b.line),
		),
	)

	const hardViolationCount = resolvedFindings.length
	const strictSplitCount = byRule.split
	const boundaryViolationCount = Num.subtract(hardViolationCount, strictSplitCount)
	const hardScore = Num.max(0, Num.subtract(100, hardRawPenalty))

	// 2. Advisory signals: calibrated to avoid rewarding arbitrary splits or penalizing legitimate collaboration.
	const directCrossDomainTables: DirectCrossDomainTableSummary[] = []
	let sameDomainSharedTables = 0
	let helperMediatedCrossDomainTables = 0

	for (const table of rawIndex.sharedTables) {
		if (table.classification === "same-domain-review") {
			sameDomainSharedTables = Num.increment(sameDomainSharedTables)
			continue
		}
		if (table.classification === "cross-domain-review") {
			const summary = summarizeUnmediatedCrossDomainTable(table)
			if (summary === null) {
				helperMediatedCrossDomainTables = Num.increment(helperMediatedCrossDomainTables)
			} else {
				directCrossDomainTables.push(summary)
			}
		}
	}

	directCrossDomainTables.sort((a, b) =>
		firstNonZero(
			Num.subtract(b.penalty, a.penalty),
			Num.subtract(b.directDomains.length, a.directDomains.length),
			Num.subtract(b.directWriters.length, a.directWriters.length),
			a.table.localeCompare(b.table),
		),
	)

	let directWritesRawPenalty = 0
	for (const entry of directCrossDomainTables) {
		directWritesRawPenalty = Num.sum(directWritesRawPenalty, entry.penalty)
		reasons.push({
			id: `advisory:direct-cross-domain-write:${entry.table}`,
			tier: "advisory",
			category: "direct-cross-domain-write",
			priority: entry.priority,
			points: entry.penalty,
			subject: entry.table,
			summary: `${plural(entry.directWriters.length, "service")} write ${entry.table} without cross-domain mediation across ${plural(entry.directDomains.length, "domain")} (${entry.directDomains.join(", ")}); ${entry.totalWriters} total writers.`,
			guidance:
				"Inspect whether one domain should own writes to this table (via a service or shared owner-domain helper) or whether the separate updates touch disjoint, intentional columns.",
			evidence: {
				table: entry.table,
				domains: entry.directDomains,
				sites: entry.directWriters.map((w) => `${w.serviceName} (${w.domain}): ${w.site}`),
				followUpCommand: `${inspect} --graph writes --search ${shellQuote(entry.table)}`,
			},
		})
	}
	const directWritesCappedPenalty = Num.min(
		SCORE_POLICY.advisoryCaps.directCrossDomainWrites,
		directWritesRawPenalty,
	)

	// Service hotspots (exploratory split window) and broad cross-domain coupling sprawl.
	const serviceHotspots: ServiceHotspotSummary[] = []
	const retainedCoordinators: RetainedCoordinatorSummary[] = []
	const crossDomainSprawl: CrossDomainSprawlSummary[] = []

	for (const service of rawIndex.services) {
		const directDeps = service.dependencies.size
		const provisionOnlyDeps = service.provisionOnlyDependencies.size
		const lines = service.largest?.lines ?? 0
		const writesCount = service.writes.length
		const directWritesCount = service.writes.filter((w) => !w.helper).length
		const outgoingDirect = (rawIndex.outgoing.get(service) ?? []).filter(
			(edge) => edge.kind !== "layer-provision",
		)
		const crossBusinessDomains = [
			...new Set(
				outgoingDirect
					.filter((edge) => edge.cross && !isInfrastructureDomain(edge.target.domain))
					.map((edge) => edge.target.domain),
			),
		].sort((a, b) => a.localeCompare(b))
		const crossDomainSharedTableCount = service.sharedTables.filter(
			(table) => table.classification === "cross-domain-review",
		).length
		const isAppRoot = service.domain.startsWith("apps/")

		// Never double-count services already penalized by strict `split` in hard guardrails.
		if (strictSplitServiceIds.has(service.id)) continue

		const inExploratoryWindow =
			directDeps >= SCORE_POLICY.thresholds.exploratoryMinDeps ||
			lines >= SCORE_POLICY.thresholds.exploratoryMinLines

		if (inExploratoryWindow) {
			const isNearCliffSize = lines >= SCORE_POLICY.thresholds.exploratoryMinLines
			const isHighFanout = directDeps >= SCORE_POLICY.thresholds.exploratoryMinDeps

			if (isNearCliffSize) {
				const domainBase =
					!isAppRoot && crossBusinessDomains.length >= 6
						? 3
						: !isAppRoot &&
							  crossBusinessDomains.length >=
									SCORE_POLICY.thresholds.broadCrossDomainMinDomains
							? 2
							: !isAppRoot && crossBusinessDomains.length >= 2
								? 1
								: 0
				const qualifiesBroadFanout =
					isHighFanout &&
					!isAppRoot &&
					crossBusinessDomains.length >= 2 &&
					(directWritesCount > 0 || lines >= 500)
				const broadFanoutFloor = qualifiesBroadFanout
					? Num.min(
							5,
							Num.sumAll([domainBase, lines >= 600 ? 1 : 0, directWritesCount >= 10 ? 1 : 0]),
						)
					: 0
				let penalty = lines >= SCORE_POLICY.thresholds.nearCliffLines ? 2 : 1
				if (!isAppRoot && (crossBusinessDomains.length >= 2 || crossDomainSharedTableCount > 0)) {
					penalty = Num.increment(penalty)
				}
				if (directWritesCount >= 10) {
					penalty = Num.increment(penalty)
				}
				if (isHighFanout) {
					penalty = Num.increment(penalty)
				}
				// Ensure growing from crossDomainSprawl or broad-fanout into near-cliff size never lowers penalty.
				penalty = Num.min(5, Num.max(penalty, Num.max(domainBase, broadFanoutFloor)))
				// Only mark high priority when near-cliff size combines with high fanout or heavy multi-domain pressure.
				const priority: ReasonPriority =
					(isHighFanout && penalty >= 4) || penalty >= 5 ? "high" : penalty >= 2 ? "medium" : "low"
				const kind = isHighFanout ? "combined" : "near-cliff-size"
				const largestSite = service.largest ?? service
				serviceHotspots.push({
					id: service.id,
					name: service.name,
					domain: service.domain,
					file: largestSite.file,
					line: largestSite.line,
					directDeps,
					provisionOnlyDeps,
					lines,
					callers: service.callers.size,
					directWrites: directWritesCount,
					writes: writesCount,
					crossBusinessDomains,
					crossDomainSharedTables: crossDomainSharedTableCount,
					penalty,
					priority,
					kind,
				})
				continue
			}

			// High direct-dep fan-out (< 900 lines): separate cohesive coordinators from mixed-responsibility hubs.
			if (isAppRoot) {
				retainedCoordinators.push({
					id: service.id,
					name: service.name,
					domain: service.domain,
					directDeps,
					provisionOnlyDeps,
					lines,
					directWrites: directWritesCount,
					writes: writesCount,
					crossBusinessDomains,
					reason: "App-layer composition root; kept intact.",
				})
				continue
			}
			if (crossBusinessDomains.length <= 1) {
				retainedCoordinators.push({
					id: service.id,
					name: service.name,
					domain: service.domain,
					directDeps,
					provisionOnlyDeps,
					lines,
					directWrites: directWritesCount,
					writes: writesCount,
					crossBusinessDomains,
					reason: "Mostly same-domain coordinator/registry; kept intact to avoid arbitrary splits.",
				})
				continue
			}
			if (directWritesCount === 0 && lines < 500) {
				retainedCoordinators.push({
					id: service.id,
					name: service.name,
					domain: service.domain,
					directDeps,
					provisionOnlyDeps,
					lines,
					directWrites: directWritesCount,
					writes: writesCount,
					crossBusinessDomains,
					reason:
						writesCount === 0
							? "Compact read-only cross-domain aggregator; kept intact."
							: "Compact cross-domain coordinator with zero direct writes (writes are helper-attributed); kept intact.",
				})
				continue
			}

			// Strictly monotonic with crossDomainSprawl: adding deps or external domains never lowers penalty.
			const domainBase =
				crossBusinessDomains.length >= 6
					? 3
					: crossBusinessDomains.length >= SCORE_POLICY.thresholds.broadCrossDomainMinDomains
						? 2
						: 1
			const sizeBonus = lines >= 600 ? 1 : 0
			const writeBonus = directWritesCount >= 10 ? 1 : 0
			const penalty = Num.min(5, Num.sumAll([domainBase, sizeBonus, writeBonus]))
			const priority: ReasonPriority = penalty >= 4 ? "high" : penalty >= 2 ? "medium" : "low"
			const largestSite = service.largest ?? service
			serviceHotspots.push({
				id: service.id,
				name: service.name,
				domain: service.domain,
				file: largestSite.file,
				line: largestSite.line,
				directDeps,
				provisionOnlyDeps,
				lines,
				callers: service.callers.size,
				directWrites: directWritesCount,
				writes: writesCount,
				crossBusinessDomains,
				crossDomainSharedTables: crossDomainSharedTableCount,
				penalty,
				priority,
				kind: "broad-fanout",
			})
			continue
		}

		// Outside exploratory split window: flag non-app services with broad cross-domain reach AND direct writes or size.
		if (
			!isAppRoot &&
			crossBusinessDomains.length >= SCORE_POLICY.thresholds.broadCrossDomainMinDomains &&
			(directWritesCount > 0 || lines >= 500)
		) {
			const penalty = crossBusinessDomains.length >= 6 ? 3 : 2
			const priority: ReasonPriority = penalty >= 3 ? "medium" : "low"
			const largestSite = service.largest ?? service
			crossDomainSprawl.push({
				id: service.id,
				name: service.name,
				domain: service.domain,
				file: largestSite.file,
				line: largestSite.line,
				directDeps,
				provisionOnlyDeps,
				lines,
				directWrites: directWritesCount,
				writes: writesCount,
				crossBusinessDomains,
				penalty,
				priority,
			})
		}
	}

	serviceHotspots.sort((a, b) =>
		firstNonZero(
			Num.subtract(b.penalty, a.penalty),
			Num.subtract(b.lines, a.lines),
			Num.subtract(b.directDeps, a.directDeps),
			a.id.localeCompare(b.id),
		),
	)
	retainedCoordinators.sort((a, b) =>
		firstNonZero(Num.subtract(b.directDeps, a.directDeps), a.id.localeCompare(b.id)),
	)
	crossDomainSprawl.sort((a, b) =>
		firstNonZero(
			Num.subtract(b.penalty, a.penalty),
			Num.subtract(b.crossBusinessDomains.length, a.crossBusinessDomains.length),
			a.id.localeCompare(b.id),
		),
	)

	let hotspotsRawPenalty = 0
	for (const hotspot of serviceHotspots) {
		hotspotsRawPenalty = Num.sum(hotspotsRawPenalty, hotspot.penalty)
		const details: string[] = [plural(hotspot.lines, "line"), plural(hotspot.directDeps, "direct dep")]
		if (hotspot.crossBusinessDomains.length > 0) {
			details.push(plural(hotspot.crossBusinessDomains.length, "external domain"))
		}
		if (hotspot.directWrites > 0) {
			details.push(plural(hotspot.directWrites, "direct write"))
		} else if (hotspot.writes > 0) {
			details.push(plural(hotspot.writes, "helper-attributed write"))
		}
		if (hotspot.crossDomainSharedTables > 0) {
			details.push(plural(hotspot.crossDomainSharedTables, "cross-domain shared table"))
		}
		const guidance =
			hotspot.kind === "near-cliff-size"
				? "Near the 1,000-line strict threshold. Split only if distinct lifecycles (such as runtime vs admin or read vs write) can be isolated without adding reverse coupling."
				: "Inspect whether callers need only a narrower read/write contract or whether this service intentionally coordinates multiple domains."
		reasons.push({
			id: `advisory:service-hotspot:${hotspot.id}`,
			tier: "advisory",
			category: "service-hotspot",
			priority: hotspot.priority,
			points: hotspot.penalty,
			subject: hotspot.name,
			summary: `${hotspot.name} (${hotspot.domain}) is near split thresholds: ${details.join(", ")}.`,
			guidance,
			evidence: {
				file: hotspot.file,
				line: hotspot.line,
				serviceId: hotspot.id,
				...(hotspot.crossBusinessDomains.length > 0
					? { domains: hotspot.crossBusinessDomains }
					: undefined),
				sites: [`${hotspot.file}:${hotspot.line}`],
				followUpCommand: `${inspect} --focus ${shellQuote(hotspot.id)}`,
			},
		})
	}

	let sprawlRawPenalty = 0
	for (const sprawl of crossDomainSprawl) {
		sprawlRawPenalty = Num.sum(sprawlRawPenalty, sprawl.penalty)
		reasons.push({
			id: `advisory:cross-domain-coupling:${sprawl.id}`,
			tier: "advisory",
			category: "cross-domain-coupling",
			priority: sprawl.priority,
			points: sprawl.penalty,
			subject: sprawl.name,
			summary: `${sprawl.name} (${sprawl.domain}) depends directly on ${plural(sprawl.crossBusinessDomains.length, "external domain")} (${sprawl.crossBusinessDomains.join(", ")}) with ${plural(sprawl.directWrites, "direct write")} and ${plural(sprawl.lines, "line")}.`,
			guidance:
				"Check whether narrow read-only facades or domain-owned helpers can reduce cross-domain fan-out without introducing wrappers.",
			evidence: {
				file: sprawl.file,
				line: sprawl.line,
				serviceId: sprawl.id,
				domains: sprawl.crossBusinessDomains,
				sites: [`${sprawl.file}:${sprawl.line}`],
				followUpCommand: `${inspect} --focus ${shellQuote(sprawl.id)}`,
			},
		})
	}

	// Cap service hotspots and cross-domain sprawl under their shared service-complexity budget
	// (35 + 20 = 55) so moving a service from sprawl into a saturated hotspot bucket never drops points
	// while the per-category capped penalties still sum to advisoryTotalPenalty.
	const combinedServiceCap = Num.sum(
		SCORE_POLICY.advisoryCaps.serviceHotspots,
		SCORE_POLICY.advisoryCaps.crossDomainCoupling,
	)
	const hotspotsCappedPenalty = Num.min(combinedServiceCap, hotspotsRawPenalty)
	const remainingServiceCap = Num.subtract(combinedServiceCap, hotspotsCappedPenalty)
	const sprawlCappedPenalty = Num.min(remainingServiceCap, sprawlRawPenalty)
	const advisoryTotalPenalty = Num.sum(
		Num.sum(directWritesCappedPenalty, hotspotsCappedPenalty),
		sprawlCappedPenalty,
	)
	const advisoryScore = Num.max(0, Num.subtract(100, advisoryTotalPenalty))

	const crossDomainNonInfraLinks = rawIndex.links.filter(
		(edge) =>
			edge.kind !== "layer-provision" &&
			edge.cross &&
			!isInfrastructureDomain(edge.target.domain) &&
			!isInfrastructureDomain(edge.source.domain),
	).length
	const bidirectionalDomainPairs = countBidirectionalDomainPairs(rawIndex.links)

	// 3. Scan coverage & uncertainty: strictly separate from hard & advisory scores.
	// Count distinct mutation sites (rawIndex.writeSites) so a single helper called by many services
	// does not inflate write attribution coverage.
	const repositoryTables = new Set<string>()
	for (const write of input.writes) {
		if (!write.owner || write.helper) continue
		const owner = rawIndex.byId.get(write.owner)
		if (owner && isRepositoryName(owner.name)) {
			repositoryTables.add(write.table)
		}
	}

	const totalWrites = rawIndex.writeSites.length
	const unattributedList: UnattributedWriteSite[] = rawIndex.writeSites
		.filter((site) => site.attributions.every((w) => !w.owner))
		.map((site) => ({
			table: site.table,
			operation: site.operation,
			source: site.source ?? "orm",
			file: site.file,
			line: site.line,
			touchesRepositoryTable: repositoryTables.has(site.table),
		}))
		.sort((a, b) =>
			firstNonZero(
				Num.subtract(Number(b.touchesRepositoryTable), Number(a.touchesRepositoryTable)),
				a.file.localeCompare(b.file),
				Num.subtract(a.line, b.line),
			),
		)

	const unattributedWrites = unattributedList.length
	const attributedWrites = Num.subtract(totalWrites, unattributedWrites)
	const rawWriteAttributionRate = totalWrites === 0 ? 1 : Num.divideUnsafe(attributedWrites, totalWrites)
	const writeAttributionRate = roundRatio(attributedWrites, totalWrites)
	const unattributedWritesOnRepoTables = unattributedList.filter((w) => w.touchesRepositoryTable).length
	const totalLinks = Num.sum(rawIndex.directLinkCount, rawIndex.provisionOnlyLinkCount)
	const rawProvisionOnlyShare =
		totalLinks === 0 ? 0 : Num.divideUnsafe(rawIndex.provisionOnlyLinkCount, totalLinks)
	const provisionOnlyShare = roundShare(rawIndex.provisionOnlyLinkCount, totalLinks)
	const servicesWithoutImplementation = rawIndex.services.filter(
		(service) => service.implementations.length === 0,
	).length
	const rawMissingImplShare =
		rawIndex.services.length === 0
			? 0
			: Num.divideUnsafe(servicesWithoutImplementation, rawIndex.services.length)

	let confidence: ConfidenceLevel = "high"
	const coverageCaveats: string[] = []
	if (input.files === 0 || rawIndex.services.length === 0) {
		confidence = "low"
		coverageCaveats.push(
			"Audit scanned 0 files or 0 Effect keys; verify the working directory and tsconfig.effect-audit.json.",
		)
	}
	if (unattributedWritesOnRepoTables > 0) {
		confidence = "low"
		coverageCaveats.push(
			`${unattributedWritesOnRepoTables} unattributed ${unattributedWritesOnRepoTables === 1 ? "write targets" : "writes target"} a repository-owned table and could mask a shared-write violation.`,
		)
	}
	if (
		totalWrites >= 5 &&
		rawWriteAttributionRate < SCORE_POLICY.thresholds.lowConfidenceMinWriteAttributionRate
	) {
		confidence = "low"
		coverageCaveats.push(
			`Only ${formatPercent(rawWriteAttributionRate)} of writes (${attributedWrites}/${totalWrites}) were statically attributed to an Effect service.`,
		)
	}
	if (rawIndex.services.length >= 10 && rawMissingImplShare >= 0.6) {
		confidence = "low"
		coverageCaveats.push(
			`${servicesWithoutImplementation}/${rawIndex.services.length} Effect keys have no statically resolved factory implementation.`,
		)
	}
	if (confidence === "high") {
		if (
			totalWrites >= 5 &&
			rawWriteAttributionRate < SCORE_POLICY.thresholds.mediumConfidenceMinWriteAttributionRate
		) {
			confidence = "medium"
			coverageCaveats.push(
				`${formatPercent(rawWriteAttributionRate)} of writes (${attributedWrites}/${totalWrites}) were statically attributed; ${unattributedWrites} remain unattributed.`,
			)
		}
		if (unattributedWrites >= SCORE_POLICY.thresholds.mediumConfidenceMaxUnattributedWrites) {
			confidence = "medium"
			coverageCaveats.push(
				`${unattributedWrites} writes remain unattributed (workflows, retention scripts, dynamic callbacks, or >${input.limitations.helperWriteMaxDepth}-hop helpers).`,
			)
		}
		if (
			rawIndex.provisionOnlyLinkCount >= 10 &&
			rawProvisionOnlyShare >= SCORE_POLICY.thresholds.mediumConfidenceMaxProvisionOnlyShare
		) {
			confidence = "medium"
			coverageCaveats.push(
				`${formatPercent(rawProvisionOnlyShare)} of links (${rawIndex.provisionOnlyLinkCount}/${totalLinks}) are only visible through Layer.provide/provideMerge.`,
			)
		}
	}

	if (confidence !== "high") {
		reasons.push({
			id: `coverage:confidence:${confidence}`,
			tier: "coverage",
			category: "scan-coverage",
			priority: confidence === "low" ? "high" : "medium",
			points: 0,
			subject: "Scan coverage",
			summary: `Static audit confidence is ${confidence}: ${coverageCaveats.join(" ")}`,
			guidance:
				"Review scan coverage and unattributed write sites before relying on a clean score to stop.",
			evidence: {
				sites: unattributedList
					.slice(0, 6)
					.map((w) => `${w.operation} ${w.table} at ${w.file}:${w.line}`),
				followUpCommand:
					options?.snapshot === undefined
						? "bun run audit:effect --json"
						: `cat -- ${shellQuote(options.snapshot)}`,
			},
		})
	}

	const topLayerWiringHubs = rawIndex.services
		.filter((service) => service.provisionOnlyDependencies.size > 0)
		.map((service) => ({
			id: service.id,
			name: service.name,
			domain: service.domain,
			directDeps: service.dependencies.size,
			provisionOnlyDeps: service.provisionOnlyDependencies.size,
		}))
		.sort((a, b) =>
			firstNonZero(Num.subtract(b.provisionOnlyDeps, a.provisionOnlyDeps), a.id.localeCompare(b.id)),
		)
		.slice(0, 8)

	// 4. Composite score (strictly monotonic even after hardScore reaches 0; hard violations always cap overall <= 49).
	const overallScore =
		hardViolationCount === 0
			? Num.round(Num.sum(50, Num.multiply(advisoryScore, 0.5)), 0)
			: Num.min(
					49,
					Num.max(
						0,
						Num.round(
							Num.subtract(
								50,
								Num.sum(
									Num.multiply(hardRawPenalty, 0.4),
									Num.multiply(advisoryTotalPenalty, 0.1),
								),
							),
							0,
						),
					),
				)

	// 5. Decision & explicit stopping rule.
	const highPriorityAdvisoryCount = reasons.filter(
		(reason) =>
			reason.tier === "advisory" && (reason.priority === "critical" || reason.priority === "high"),
	).length

	const stoppingChecks: StoppingRuleCheck[] = [
		{
			id: "hard-guardrails",
			label: "Hard architectural guardrails",
			passed: hardViolationCount === 0,
			actual: `${plural(hardViolationCount, "violation")} (${hardScore}/100)`,
			target: "0 violations (100/100)",
		},
		{
			id: "advisory-threshold",
			label: "Advisory architecture health",
			passed: advisoryScore >= SCORE_POLICY.thresholds.stopMinAdvisoryScore,
			actual: `${advisoryScore}/100`,
			target: `>= ${SCORE_POLICY.thresholds.stopMinAdvisoryScore}/100`,
		},
		{
			id: "high-priority-advisory",
			label: "High-priority advisory items",
			passed: highPriorityAdvisoryCount === 0,
			actual: `${highPriorityAdvisoryCount} high-priority`,
			target: "0 high-priority",
		},
		{
			id: "scan-confidence",
			label: "Static scan coverage confidence",
			passed: confidence !== "low",
			actual: `${confidence} (${formatPercent(writeAttributionRate)} writes attributed)`,
			target: "high or medium",
		},
	]

	const canAutoStop = stoppingChecks.every((check) => check.passed)

	let action: ActionSignal
	let headline: string
	let stoppingSummary: string

	if (hardViolationCount > 0) {
		action = "continue"
		headline = "Hard guardrail violations detected; fix them before stopping."
		stoppingSummary = `Cannot stop: ${plural(hardViolationCount, "hard guardrail violation")} remain (${boundaryViolationCount} boundary, ${strictSplitCount} strict split).`
	} else if (advisoryScore <= SCORE_POLICY.thresholds.continueMaxAdvisoryScore) {
		action = "continue"
		headline =
			"Hard guardrails pass, but advisory pressure is high; address top cross-domain boundaries before stopping."
		stoppingSummary = `Continue improving: advisory score is ${advisoryScore}/100 (below ${Num.increment(SCORE_POLICY.thresholds.continueMaxAdvisoryScore)}/100).`
	} else if (canAutoStop) {
		action = "stop"
		headline = "Hard guardrails pass and advisory pressure is low; stop refactoring."
		stoppingSummary =
			"Automatic stop criteria met: 0 hard violations, advisory >= 85/100, 0 high-priority advisory items, and acceptable scan coverage."
	} else if (confidence === "low") {
		action = "review"
		if (
			advisoryScore >= SCORE_POLICY.thresholds.stopMinAdvisoryScore &&
			highPriorityAdvisoryCount === 0
		) {
			headline = "Scores look clean, but scan confidence is low; inspect coverage gaps before stopping."
			stoppingSummary =
				"Review coverage gaps before stopping: low static write attribution, empty scan, or unattributed writes touching repository tables."
		} else {
			headline =
				"Hard guardrails pass, but scan confidence is low and advisory items remain; resolve coverage gaps and inspect top advisory items before stopping."
			stoppingSummary = `Review gate before stopping: scan confidence is low and advisory is ${advisoryScore}/100 with ${highPriorityAdvisoryCount} high-priority advisory ${highPriorityAdvisoryCount === 1 ? "item" : "items"}. Resolve coverage concerns as well as confirming remaining advisory items are intentional.`
		}
	} else {
		action = "review"
		headline =
			"Hard guardrails pass; inspect top advisory items against source and stop without editing if they are intentional."
		stoppingSummary = `Review gate before stopping: advisory is ${advisoryScore}/100 with ${highPriorityAdvisoryCount} high-priority advisory ${highPriorityAdvisoryCount === 1 ? "item" : "items"}. Stop once remaining items are confirmed intentional rather than splitting cohesive services mechanically.`
	}

	reasons.sort(compareReasons)
	const limitedReasons = options?.limit !== undefined ? reasons.slice(0, options.limit) : reasons

	// Snapshot every service's direct and provision-only target IDs so baseline comparison
	// catches Layer.provide shifts and sibling splits across the entire graph.
	const trackedServices: TrackedServiceSnapshot[] = rawIndex.services
		.map((service) => ({
			id: service.id,
			key: service.key,
			name: service.name,
			domain: service.domain,
			file: service.file,
			directDeps: service.dependencies.size,
			provisionOnlyDeps: service.provisionOnlyDependencies.size,
			directTargets: [...service.dependencies.keys()].sort((a, b) => a.localeCompare(b)),
			provisionOnlyTargets: [...service.provisionOnlyDependencies.keys()].sort((a, b) =>
				a.localeCompare(b),
			),
			lines: service.largest?.lines ?? 0,
			directWrites: service.writes.filter((w) => !w.helper).length,
			writes: service.writes.length,
		}))
		.sort((a, b) => a.id.localeCompare(b.id))

	return {
		schemaVersion: SCORE_POLICY.schemaVersion,
		action,
		headline,
		scores: {
			overall: overallScore,
			hard: hardScore,
			advisory: advisoryScore,
		},
		stoppingRule: {
			canAutoStop,
			summary: stoppingSummary,
			checks: stoppingChecks,
		},
		hard: {
			score: hardScore,
			passed: hardViolationCount === 0,
			violationCount: hardViolationCount,
			boundaryViolationCount,
			strictSplitCount,
			strictSplitServiceIds: [...strictSplitServiceIds].sort((a, b) => a.localeCompare(b)),
			rawPenalty: hardRawPenalty,
			byRule,
			findings: hardFindings,
		},
		advisory: {
			score: advisoryScore,
			totalPenalty: advisoryTotalPenalty,
			highPriorityCount: highPriorityAdvisoryCount,
			categories: {
				directCrossDomainWrites: {
					count: directCrossDomainTables.length,
					rawPenalty: directWritesRawPenalty,
					cappedPenalty: directWritesCappedPenalty,
					cap: SCORE_POLICY.advisoryCaps.directCrossDomainWrites,
				},
				serviceHotspots: {
					count: serviceHotspots.length,
					rawPenalty: hotspotsRawPenalty,
					cappedPenalty: hotspotsCappedPenalty,
					cap: combinedServiceCap,
				},
				crossDomainCoupling: {
					count: crossDomainSprawl.length,
					rawPenalty: sprawlRawPenalty,
					cappedPenalty: sprawlCappedPenalty,
					cap: combinedServiceCap,
				},
			},
			signals: {
				directCrossDomainTables,
				serviceHotspots,
				crossDomainSprawl,
			},
			context: {
				sameDomainSharedTables,
				helperMediatedCrossDomainTables,
				retainedCoordinators,
				crossDomainNonInfraLinks,
				bidirectionalDomainPairs,
			},
		},
		coverage: {
			confidence,
			files: input.files,
			services: rawIndex.services.length,
			directLinks: rawIndex.directLinkCount,
			provisionOnlyLinks: rawIndex.provisionOnlyLinkCount,
			provisionOnlyShare,
			totalWrites,
			attributedWrites,
			unattributedWrites,
			writeAttributionRate,
			unattributedWritesOnRepoTables,
			servicesWithoutImplementation,
			unattributedSample: unattributedList.slice(0, 12),
			topLayerWiringHubs,
			notes: input.limitations.notes,
		},
		totalReasons: reasons.length,
		reasons: limitedReasons,
		trackedServices,
	}
}

export function compareScoreReports(
	baseline: ScoreReport,
	current: ScoreReport,
	baselinePath: string,
): ScoreComparison {
	const improvements: ComparisonItem[] = []
	const regressions: ComparisonItem[] = []
	const notes: ComparisonItem[] = []

	// 1. Hard guardrails: compare exact finding identities (independent of `--limit` and counts)
	// so resolving one violation can never hide introducing a new violation under the same rule.
	const prevFindings = new Map(baseline.hard.findings.map((f) => [f.fingerprint, f]))
	const currFindings = new Map(current.hard.findings.map((f) => [f.fingerprint, f]))
	for (const [fp, finding] of currFindings) {
		if (!prevFindings.has(fp)) {
			regressions.push({
				axis: "hard",
				kind: "hard-violation-added",
				subject: finding.rawRule,
				detail: `New hard "${finding.rawRule}" violation on ${finding.subject} (${finding.file}:${finding.line}): ${finding.message}`,
			})
		}
	}
	for (const [fp, finding] of prevFindings) {
		if (!currFindings.has(fp)) {
			improvements.push({
				axis: "hard",
				kind: "hard-violation-resolved",
				subject: finding.rawRule,
				detail: `Resolved hard "${finding.rawRule}" violation on ${finding.subject} (${finding.file}).`,
			})
		}
	}

	// Resolve unambiguous one-to-one file moves (same domain+name, or unique Effect key across domains)
	// once so cross-domain writers, Layer.provide shifts, hotspots, and sprawl follow moved services consistently.
	const prevServices = new Map(baseline.trackedServices.map((s) => [s.id, s]))
	const currServices = new Map(current.trackedServices.map((s) => [s.id, s]))
	const prevByDomainName = new Map<string, TrackedServiceSnapshot[]>()
	const prevByKey = new Map<string, TrackedServiceSnapshot[]>()
	for (const svc of baseline.trackedServices) {
		const dnKey = `${svc.domain}#${svc.name}`
		const dnList = prevByDomainName.get(dnKey) ?? []
		dnList.push(svc)
		prevByDomainName.set(dnKey, dnList)
		if (svc.key !== undefined && svc.key.length > 0) {
			const kList = prevByKey.get(svc.key) ?? []
			kList.push(svc)
			prevByKey.set(svc.key, kList)
		}
	}
	const currByDomainName = new Map<string, TrackedServiceSnapshot[]>()
	const currByKey = new Map<string, TrackedServiceSnapshot[]>()
	for (const svc of current.trackedServices) {
		const dnKey = `${svc.domain}#${svc.name}`
		const dnList = currByDomainName.get(dnKey) ?? []
		dnList.push(svc)
		currByDomainName.set(dnKey, dnList)
		if (svc.key !== undefined && svc.key.length > 0) {
			const kList = currByKey.get(svc.key) ?? []
			kList.push(svc)
			currByKey.set(svc.key, kList)
		}
	}
	// Prefer unambiguous unique Effect key matches first (even across domains), then fall back
	// to unique same-domain + same-name matches for snapshots without keys.
	const movedServiceId = new Map<string, string>()
	const movedFromId = new Map<string, string>()
	for (const [id, prev] of prevServices) {
		if (currServices.has(id)) continue
		if (prev.key === undefined || prev.key.length === 0) continue
		const prevGroup = prevByKey.get(prev.key)
		const currGroup = currByKey.get(prev.key)
		if (
			prevGroup &&
			prevGroup.length === 1 &&
			currGroup &&
			currGroup.length === 1 &&
			currGroup[0] &&
			!prevServices.has(currGroup[0].id) &&
			!movedFromId.has(currGroup[0].id)
		) {
			movedServiceId.set(id, currGroup[0].id)
			movedFromId.set(currGroup[0].id, id)
		}
	}
	for (const [id, prev] of prevServices) {
		if (currServices.has(id) || movedServiceId.has(id)) continue
		const dnKey = `${prev.domain}#${prev.name}`
		const prevGroup = prevByDomainName.get(dnKey)
		const currGroup = currByDomainName.get(dnKey)
		if (
			prevGroup &&
			prevGroup.length === 1 &&
			currGroup &&
			currGroup.length === 1 &&
			currGroup[0] &&
			!prevServices.has(currGroup[0].id) &&
			!movedFromId.has(currGroup[0].id)
		) {
			movedServiceId.set(id, currGroup[0].id)
			movedFromId.set(currGroup[0].id, id)
		}
	}

	// 2. Unmediated cross-domain table writes (comparing penalty, domain/writer counts, and writer identity sets).
	const prevTables = new Map(baseline.advisory.signals.directCrossDomainTables.map((t) => [t.table, t]))
	const currTables = new Map(current.advisory.signals.directCrossDomainTables.map((t) => [t.table, t]))
	for (const [table, curr] of currTables) {
		const prev = prevTables.get(table)
		if (!prev) {
			regressions.push({
				axis: "advisory",
				kind: "direct-cross-domain-write-added",
				subject: table,
				detail: `New unmediated cross-domain write table ${table} (${curr.directWriters.length} writers across ${curr.directDomains.join(", ")}).`,
			})
			continue
		}
		const prevWriterIds = new Set(
			prev.directWriters.map((w) => movedServiceId.get(w.serviceId) ?? w.serviceId),
		)
		const currWriterIds = new Set(curr.directWriters.map((w) => w.serviceId))
		const addedWriters = curr.directWriters.filter((w) => !prevWriterIds.has(w.serviceId))
		const removedWriters = prev.directWriters.filter(
			(w) => !currWriterIds.has(movedServiceId.get(w.serviceId) ?? w.serviceId),
		)

		if (
			curr.penalty > prev.penalty ||
			curr.directDomains.length > prev.directDomains.length ||
			curr.directWriters.length > prev.directWriters.length
		) {
			regressions.push({
				axis: "advisory",
				kind: "direct-cross-domain-write-worsened",
				subject: table,
				detail: `${table} unmediated cross-domain write surface grew (${prev.directWriters.length} -> ${curr.directWriters.length} writers, ${prev.directDomains.length} -> ${curr.directDomains.length} domains).`,
			})
		} else if (
			curr.penalty < prev.penalty ||
			curr.directDomains.length < prev.directDomains.length ||
			curr.directWriters.length < prev.directWriters.length
		) {
			if (addedWriters.length > 0) {
				regressions.push({
					axis: "advisory",
					kind: "direct-cross-domain-writer-added",
					subject: table,
					detail: `${table} gained new unmediated writer(s): ${addedWriters.map((w) => w.serviceName).join(", ")}.`,
				})
			}
			improvements.push({
				axis: "advisory",
				kind: "direct-cross-domain-write-narrowed",
				subject: table,
				detail: `${table} unmediated cross-domain write surface narrowed (${prev.directWriters.length} -> ${curr.directWriters.length} writers, ${prev.directDomains.length} -> ${curr.directDomains.length} domains).`,
			})
		} else if (addedWriters.length > 0) {
			regressions.push({
				axis: "advisory",
				kind: "direct-cross-domain-writer-swapped",
				subject: table,
				detail: `${table} replaced unmediated writer(s) (${removedWriters.map((w) => w.serviceName).join(", ")} -> ${addedWriters.map((w) => w.serviceName).join(", ")}).`,
			})
		}
	}
	for (const [table] of prevTables) {
		if (!currTables.has(table)) {
			improvements.push({
				axis: "advisory",
				kind: "direct-cross-domain-write-resolved",
				subject: table,
				detail: `${table} no longer has unmediated writes across multiple domains.`,
			})
		}
	}

	// 3. Anti-gaming Layer.provide target-shift check across EVERY service in the graph.
	const layerShiftedServices = new Set<string>()
	for (const [id, prev] of prevServices) {
		const mappedId = movedServiceId.get(id) ?? id
		const curr = currServices.get(mappedId)
		if (!curr) continue
		const currDirect = new Set(curr.directTargets)
		const currProvOnly = new Set(curr.provisionOnlyTargets)
		const shiftedTargets = prev.directTargets.filter((target) => {
			const mappedTarget = movedServiceId.get(target) ?? target
			return !currDirect.has(mappedTarget) && currProvOnly.has(mappedTarget)
		})
		if (shiftedTargets.length > 0) {
			layerShiftedServices.add(id)
			layerShiftedServices.add(curr.id)
			const names = shiftedTargets.slice(0, 4).map((t) => t.split("#")[1] ?? t)
			const extra =
				shiftedTargets.length > 4 ? ` (+${Num.subtract(shiftedTargets.length, 4)} more)` : ""
			regressions.push({
				axis: "anti-gaming",
				kind: "layer-provision-shift",
				subject: curr.name,
				detail: `${curr.name} moved ${plural(shiftedTargets.length, "direct dependency", "direct dependencies")} into Layer.provide without removing them (${names.join(", ")}${extra}).`,
			})
		}
	}

	// Track newly added services per domain (excluding unambiguous file moves) so sibling splits are surfaced.
	const addedServicesByDomain = new Map<string, string[]>()
	for (const [id, curr] of currServices) {
		if (prevServices.has(id) || movedFromId.has(id)) continue
		const list = addedServicesByDomain.get(curr.domain) ?? []
		list.push(curr.name)
		addedServicesByDomain.set(curr.domain, list)
	}

	// 4. Service hotspots (respecting file moves and de-escalation from hard strict-split findings).
	const prevStrictSplitIds = new Set(baseline.hard.strictSplitServiceIds)
	const currStrictSplitIds = new Set(current.hard.strictSplitServiceIds)
	const prevHotspots = new Map(baseline.advisory.signals.serviceHotspots.map((s) => [s.id, s]))
	const currHotspots = new Map(current.advisory.signals.serviceHotspots.map((s) => [s.id, s]))
	for (const [id, curr] of currHotspots) {
		const prevId = movedFromId.get(id) ?? id
		const prev = prevHotspots.get(prevId)
		if (!prev) {
			if (prevStrictSplitIds.has(prevId)) {
				notes.push({
					axis: "advisory",
					kind: "service-hotspot-deescalated",
					subject: curr.name,
					detail: `${curr.name} moved from a hard strict-split violation into the advisory watchlist (${curr.lines} lines, ${curr.directDeps} direct deps).`,
				})
				continue
			}
			regressions.push({
				axis: "advisory",
				kind: "service-hotspot-added",
				subject: curr.name,
				detail: `${curr.name} entered the split hotspot watchlist (${curr.lines} lines, ${curr.directDeps} direct deps, penalty ${curr.penalty}).`,
			})
		} else {
			if (curr.penalty > prev.penalty) {
				regressions.push({
					axis: "advisory",
					kind: "service-hotspot-worsened",
					subject: curr.name,
					detail: `${curr.name} hotspot penalty increased (${prev.penalty} -> ${curr.penalty}; ${prev.lines} -> ${curr.lines} lines, ${prev.directDeps} -> ${curr.directDeps} deps).`,
				})
			} else if (curr.penalty < prev.penalty && !layerShiftedServices.has(id)) {
				improvements.push({
					axis: "advisory",
					kind: "service-hotspot-improved",
					subject: curr.name,
					detail: `${curr.name} hotspot penalty decreased (${prev.penalty} -> ${curr.penalty}; ${prev.lines} -> ${curr.lines} lines, ${prev.directDeps} -> ${curr.directDeps} deps).`,
				})
			}
			// Check for new same-domain siblings whenever a hotspot shrinks (even if its penalty stays flat or rises).
			if ((curr.lines < prev.lines || curr.penalty < prev.penalty) && !layerShiftedServices.has(id)) {
				const newSiblings = addedServicesByDomain.get(curr.domain)
				if (newSiblings && newSiblings.length > 0) {
					notes.push({
						axis: "anti-gaming",
						kind: "same-domain-service-added-on-shrink",
						subject: curr.name,
						detail: `New same-domain service(s) appeared while ${curr.name} shrank (${newSiblings.join(", ")}); verify this isolated a real lifecycle rather than moving code sideways.`,
					})
				}
			}
		}
	}
	for (const [id, prev] of prevHotspots) {
		const currId = movedServiceId.get(id) ?? id
		if (!currHotspots.has(currId) && !currStrictSplitIds.has(currId) && !layerShiftedServices.has(id)) {
			improvements.push({
				axis: "advisory",
				kind: "service-hotspot-resolved",
				subject: prev.name,
				detail: `${prev.name} left the split hotspot watchlist.`,
			})
			const siblingDomain = currServices.get(currId)?.domain ?? prev.domain
			const newSiblings = addedServicesByDomain.get(siblingDomain)
			if (newSiblings && newSiblings.length > 0) {
				notes.push({
					axis: "anti-gaming",
					kind: "same-domain-service-added-on-shrink",
					subject: prev.name,
					detail: `New same-domain service(s) appeared while ${prev.name} left the watchlist (${newSiblings.join(", ")}); verify this isolated a real lifecycle rather than moving code sideways.`,
				})
			}
		}
	}

	// 5. Broad cross-domain sprawl services (comparing membership AND severity changes, respecting file moves and de-escalation).
	const prevSprawl = new Map(baseline.advisory.signals.crossDomainSprawl.map((s) => [s.id, s]))
	const currSprawl = new Map(current.advisory.signals.crossDomainSprawl.map((s) => [s.id, s]))
	for (const [id, curr] of currSprawl) {
		const prevId = movedFromId.get(id) ?? id
		const prev = prevSprawl.get(prevId)
		if (!prev) {
			const prevHotspot = prevHotspots.get(prevId)
			if (
				prevStrictSplitIds.has(prevId) ||
				(prevHotspot !== undefined &&
					curr.penalty <= prevHotspot.penalty &&
					curr.crossBusinessDomains.length <= prevHotspot.crossBusinessDomains.length)
			) {
				notes.push({
					axis: "advisory",
					kind: "cross-domain-sprawl-deescalated",
					subject: curr.name,
					detail: `${curr.name} left the split hotspot watchlist and now appears only in broad cross-domain coupling (${curr.crossBusinessDomains.length} external domains).`,
				})
				continue
			}
			regressions.push({
				axis: "advisory",
				kind: "cross-domain-sprawl-added",
				subject: curr.name,
				detail: `${curr.name} now reaches ${curr.crossBusinessDomains.length} external domains with ${plural(curr.directWrites, "direct write")}.`,
			})
		} else if (
			curr.penalty > prev.penalty ||
			curr.crossBusinessDomains.length > prev.crossBusinessDomains.length
		) {
			regressions.push({
				axis: "advisory",
				kind: "cross-domain-sprawl-worsened",
				subject: curr.name,
				detail: `${curr.name} cross-domain reach grew (${prev.crossBusinessDomains.length} -> ${curr.crossBusinessDomains.length} external domains, penalty ${prev.penalty} -> ${curr.penalty}).`,
			})
		} else if (
			(curr.penalty < prev.penalty ||
				curr.crossBusinessDomains.length < prev.crossBusinessDomains.length) &&
			!layerShiftedServices.has(id)
		) {
			improvements.push({
				axis: "advisory",
				kind: "cross-domain-sprawl-improved",
				subject: curr.name,
				detail: `${curr.name} cross-domain reach narrowed (${prev.crossBusinessDomains.length} -> ${curr.crossBusinessDomains.length} external domains, penalty ${prev.penalty} -> ${curr.penalty}).`,
			})
		}
	}
	for (const [id, prev] of prevSprawl) {
		const currId = movedServiceId.get(id) ?? id
		if (
			!currSprawl.has(currId) &&
			!currHotspots.has(currId) &&
			!currStrictSplitIds.has(currId) &&
			!layerShiftedServices.has(id)
		) {
			improvements.push({
				axis: "advisory",
				kind: "cross-domain-sprawl-resolved",
				subject: prev.name,
				detail: `${prev.name} left the broad cross-domain sprawl watchlist.`,
			})
		}
	}

	// 6. Coverage regressions: empty scans and hiding writes behind unattributed helpers are flagged explicitly.
	const isEmptyCurrentScanAgainstBaseline =
		(current.coverage.files === 0 || current.coverage.services === 0) && baseline.coverage.services > 0
	if (isEmptyCurrentScanAgainstBaseline) {
		regressions.push({
			axis: "coverage",
			kind: "empty-scan",
			subject: "Scan coverage",
			detail: `Current scan resolved ${current.coverage.services} Effect keys across ${current.coverage.files} files (baseline had ${baseline.coverage.services} keys); comparison cannot verify improvements.`,
		})
	}

	const unattributedDelta = Num.subtract(
		current.coverage.unattributedWrites,
		baseline.coverage.unattributedWrites,
	)
	if (unattributedDelta > 0) {
		regressions.push({
			axis: "coverage",
			kind: "unattributed-writes-increased",
			subject: "Scan coverage",
			detail: `Unattributed writes increased from ${baseline.coverage.unattributedWrites} to ${current.coverage.unattributedWrites} (+${unattributedDelta}); verify no writes were hidden behind dynamic helpers.`,
		})
	} else if (unattributedDelta < 0) {
		improvements.push({
			axis: "coverage",
			kind: "unattributed-writes-decreased",
			subject: "Scan coverage",
			detail: `Unattributed writes decreased from ${baseline.coverage.unattributedWrites} to ${current.coverage.unattributedWrites} (${unattributedDelta}).`,
		})
	}

	const repoUnattrDelta = Num.subtract(
		current.coverage.unattributedWritesOnRepoTables,
		baseline.coverage.unattributedWritesOnRepoTables,
	)
	if (repoUnattrDelta > 0) {
		regressions.push({
			axis: "coverage",
			kind: "unattributed-repo-table-writes-increased",
			subject: "Scan coverage",
			detail: `Unattributed writes on repository-owned tables increased by +${repoUnattrDelta}.`,
		})
	}

	if (CONFIDENCE_RANK[current.coverage.confidence] < CONFIDENCE_RANK[baseline.coverage.confidence]) {
		regressions.push({
			axis: "coverage",
			kind: "confidence-degraded",
			subject: "Scan coverage",
			detail: `Scan confidence degraded from ${baseline.coverage.confidence} to ${current.coverage.confidence}.`,
		})
	}

	// Structural context deltas (helpful when narrowing edges even without crossing a watchlist threshold).
	const crossLinksDelta = Num.subtract(
		current.advisory.context.crossDomainNonInfraLinks,
		baseline.advisory.context.crossDomainNonInfraLinks,
	)
	const bidirDelta = Num.subtract(
		current.advisory.context.bidirectionalDomainPairs,
		baseline.advisory.context.bidirectionalDomainPairs,
	)
	if (crossLinksDelta < 0 && layerShiftedServices.size === 0) {
		improvements.push({
			axis: "advisory",
			kind: "cross-domain-links-reduced",
			subject: "Cross-domain edges",
			detail: `Non-infrastructure cross-domain direct links decreased from ${baseline.advisory.context.crossDomainNonInfraLinks} to ${current.advisory.context.crossDomainNonInfraLinks} (${crossLinksDelta}).`,
		})
	} else if (crossLinksDelta > 0) {
		notes.push({
			axis: "advisory",
			kind: "cross-domain-links-increased",
			subject: "Cross-domain edges",
			detail: `Non-infrastructure cross-domain direct links increased by +${crossLinksDelta} (${baseline.advisory.context.crossDomainNonInfraLinks} -> ${current.advisory.context.crossDomainNonInfraLinks}).`,
		})
	}
	if (bidirDelta > 0) {
		notes.push({
			axis: "advisory",
			kind: "bidirectional-domain-pairs-increased",
			subject: "Domain boundaries",
			detail: `Bidirectional non-infrastructure domain pairs increased by +${bidirDelta} (${baseline.advisory.context.bidirectionalDomainPairs} -> ${current.advisory.context.bidirectionalDomainPairs}). Check for unintended reverse dependencies.`,
		})
	} else if (bidirDelta < 0 && layerShiftedServices.size === 0) {
		improvements.push({
			axis: "advisory",
			kind: "bidirectional-domain-pairs-reduced",
			subject: "Domain boundaries",
			detail: `Bidirectional non-infrastructure domain pairs decreased from ${baseline.advisory.context.bidirectionalDomainPairs} to ${current.advisory.context.bidirectionalDomainPairs} (${bidirDelta}).`,
		})
	}

	const deltas = {
		overall: Num.subtract(current.scores.overall, baseline.scores.overall),
		hard: Num.subtract(current.scores.hard, baseline.scores.hard),
		advisory: Num.subtract(current.scores.advisory, baseline.scores.advisory),
		hardViolations: Num.subtract(current.hard.violationCount, baseline.hard.violationCount),
		directCrossDomainTables: Num.subtract(
			current.advisory.categories.directCrossDomainWrites.count,
			baseline.advisory.categories.directCrossDomainWrites.count,
		),
		serviceHotspots: Num.subtract(
			current.advisory.categories.serviceHotspots.count,
			baseline.advisory.categories.serviceHotspots.count,
		),
		crossDomainSprawl: Num.subtract(
			current.advisory.categories.crossDomainCoupling.count,
			baseline.advisory.categories.crossDomainCoupling.count,
		),
		crossDomainNonInfraLinks: crossLinksDelta,
		bidirectionalDomainPairs: bidirDelta,
		unattributedWrites: unattributedDelta,
		provisionOnlyLinks: Num.subtract(
			current.coverage.provisionOnlyLinks,
			baseline.coverage.provisionOnlyLinks,
		),
	}

	const hasHardRegression = regressions.some((item) => item.axis === "hard")

	let verdict: ComparisonVerdict
	let summary: string
	if (isEmptyCurrentScanAgainstBaseline) {
		verdict = "regressed"
		summary =
			"Current scan resolved 0 files or 0 Effect keys against a non-empty baseline; comparison cannot verify improvements."
	} else if (hasHardRegression || (regressions.length > 0 && improvements.length === 0)) {
		verdict = "regressed"
		summary = `Regressed against baseline (${plural(regressions.length, "regression")}, ${plural(improvements.length, "improvement")}).`
	} else if (regressions.length > 0 && improvements.length > 0) {
		verdict = "mixed"
		summary = `Mixed change: ${plural(improvements.length, "improvement")}, but ${plural(regressions.length, "regression")} detected. Inspect every regression before accepting.`
	} else if (improvements.length > 0) {
		verdict = "improved"
		summary = `Improved against baseline with zero regressions (${plural(improvements.length, "improvement")}).`
	} else {
		verdict = "unchanged"
		summary = "No material architectural score or boundary changes relative to baseline."
	}

	return {
		baselinePath,
		verdict,
		summary,
		deltas,
		confidenceChange: {
			before: baseline.coverage.confidence,
			after: current.coverage.confidence,
		},
		improvements,
		regressions,
		notes,
	}
}

const ConfidenceSchema = Schema.Literals(["high", "medium", "low"])
const ActionSchema = Schema.Literals(["continue", "review", "stop"])
const PrioritySchema = Schema.Literals(["critical", "high", "medium", "low"])
const HardRuleSchema = Schema.Literals([
	"cycle",
	"shared-write",
	"repository-dependency",
	"direct-storage",
	"split",
	"other",
])

const HardFindingSnapshotSchema = Schema.Struct({
	fingerprint: Schema.String,
	rule: HardRuleSchema,
	rawRule: Schema.String,
	serviceId: Schema.NullOr(Schema.String),
	file: Schema.String,
	line: Schema.Number,
	subject: Schema.String,
	message: Schema.String,
})

const DirectCrossDomainTableSchema = Schema.Struct({
	table: Schema.String,
	directDomains: Schema.Array(Schema.String),
	directWriters: Schema.Array(
		Schema.Struct({
			serviceId: Schema.String,
			serviceName: Schema.String,
			domain: Schema.String,
			usesRawSql: Schema.Boolean,
			site: Schema.String,
		}),
	),
	totalWriters: Schema.Number,
	penalty: Schema.Number,
	priority: PrioritySchema,
})

const ServiceHotspotSchema = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	domain: Schema.String,
	file: Schema.String,
	line: Schema.Number,
	directDeps: Schema.Number,
	provisionOnlyDeps: Schema.Number,
	lines: Schema.Number,
	callers: Schema.Number,
	directWrites: Schema.Number,
	writes: Schema.Number,
	crossBusinessDomains: Schema.Array(Schema.String),
	crossDomainSharedTables: Schema.Number,
	penalty: Schema.Number,
	priority: PrioritySchema,
	kind: Schema.Literals(["near-cliff-size", "broad-fanout", "combined"]),
})

const CrossDomainSprawlSchema = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	domain: Schema.String,
	file: Schema.String,
	line: Schema.Number,
	directDeps: Schema.Number,
	provisionOnlyDeps: Schema.Number,
	lines: Schema.Number,
	directWrites: Schema.Number,
	writes: Schema.Number,
	crossBusinessDomains: Schema.Array(Schema.String),
	penalty: Schema.Number,
	priority: PrioritySchema,
})

const TrackedServiceSchema = Schema.Struct({
	id: Schema.String,
	key: Schema.optionalKey(Schema.String),
	name: Schema.String,
	domain: Schema.String,
	file: Schema.String,
	directDeps: Schema.Number,
	provisionOnlyDeps: Schema.Number,
	directTargets: Schema.Array(Schema.String),
	provisionOnlyTargets: Schema.Array(Schema.String),
	lines: Schema.Number,
	directWrites: Schema.Number,
	writes: Schema.Number,
})

const ScoreReportBaselineSchema = Schema.Struct({
	schemaVersion: Schema.Number,
	action: ActionSchema,
	headline: Schema.String,
	scores: Schema.Struct({
		overall: Schema.Number,
		hard: Schema.Number,
		advisory: Schema.Number,
	}),
	hard: Schema.Struct({
		score: Schema.Number,
		passed: Schema.Boolean,
		violationCount: Schema.Number,
		boundaryViolationCount: Schema.Number,
		strictSplitCount: Schema.Number,
		strictSplitServiceIds: Schema.Array(Schema.String),
		rawPenalty: Schema.Number,
		byRule: Schema.Struct({
			cycle: Schema.Number,
			"shared-write": Schema.Number,
			"repository-dependency": Schema.Number,
			"direct-storage": Schema.Number,
			split: Schema.Number,
			other: Schema.Number,
		}),
		findings: Schema.Array(HardFindingSnapshotSchema),
	}),
	advisory: Schema.Struct({
		score: Schema.Number,
		totalPenalty: Schema.Number,
		highPriorityCount: Schema.Number,
		categories: Schema.Struct({
			directCrossDomainWrites: Schema.Struct({
				count: Schema.Number,
				rawPenalty: Schema.Number,
				cappedPenalty: Schema.Number,
				cap: Schema.Number,
			}),
			serviceHotspots: Schema.Struct({
				count: Schema.Number,
				rawPenalty: Schema.Number,
				cappedPenalty: Schema.Number,
				cap: Schema.Number,
			}),
			crossDomainCoupling: Schema.Struct({
				count: Schema.Number,
				rawPenalty: Schema.Number,
				cappedPenalty: Schema.Number,
				cap: Schema.Number,
			}),
		}),
		signals: Schema.Struct({
			directCrossDomainTables: Schema.Array(DirectCrossDomainTableSchema),
			serviceHotspots: Schema.Array(ServiceHotspotSchema),
			crossDomainSprawl: Schema.Array(CrossDomainSprawlSchema),
		}),
		context: Schema.Struct({
			sameDomainSharedTables: Schema.Number,
			helperMediatedCrossDomainTables: Schema.Number,
			crossDomainNonInfraLinks: Schema.Number,
			bidirectionalDomainPairs: Schema.Number,
		}),
	}),
	coverage: Schema.Struct({
		confidence: ConfidenceSchema,
		files: Schema.Number,
		services: Schema.Number,
		directLinks: Schema.Number,
		provisionOnlyLinks: Schema.Number,
		provisionOnlyShare: Schema.Number,
		totalWrites: Schema.Number,
		attributedWrites: Schema.Number,
		unattributedWrites: Schema.Number,
		writeAttributionRate: Schema.Number,
		unattributedWritesOnRepoTables: Schema.Number,
		servicesWithoutImplementation: Schema.Number,
	}),
	trackedServices: Schema.Array(TrackedServiceSchema),
})

const SiteSchema = Schema.Struct({
	file: Schema.String,
	line: Schema.Number,
})

const AccessSchema = Schema.Struct({
	file: Schema.String,
	line: Schema.Number,
	target: Schema.String,
	via: Schema.String,
})

const ProvisionSchema = Schema.Struct({
	file: Schema.String,
	line: Schema.Number,
	source: Schema.String,
	target: Schema.String,
	via: Schema.Literals(["Layer.provide", "Layer.provideMerge"]),
})

const WriteSchema = Schema.Struct({
	file: Schema.String,
	line: Schema.Number,
	offset: Schema.optionalKey(Schema.Number),
	table: Schema.String,
	operation: Schema.String,
	owner: Schema.optionalKey(Schema.String),
	source: Schema.optionalKey(Schema.Literals(["orm", "raw-sql"])),
	helper: Schema.optionalKey(Schema.String),
	callChain: Schema.optionalKey(Schema.Array(SiteSchema)),
})

export const AuditReportSchema = Schema.Struct({
	files: Schema.Number,
	services: Schema.Array(
		Schema.Struct({
			file: Schema.String,
			line: Schema.Number,
			id: Schema.String,
			name: Schema.String,
			key: Schema.String,
			implementations: Schema.Array(
				Schema.Struct({
					file: Schema.String,
					line: Schema.Number,
					lines: Schema.Number,
				}),
			),
			accesses: Schema.Array(AccessSchema),
			provisions: Schema.optionalKey(Schema.Array(ProvisionSchema)),
		}),
	),
	consumers: Schema.optionalKey(Schema.Array(AccessSchema)),
	writes: Schema.Array(WriteSchema),
	factories: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				...SiteSchema.fields,
				id: Schema.String,
				name: Schema.String,
				lines: Schema.Number,
				usedBy: Schema.Array(Schema.String),
			}),
		),
	),
	findings: Schema.Array(
		Schema.Struct({
			file: Schema.String,
			line: Schema.Number,
			rule: Schema.String,
			message: Schema.String,
			serviceId: Schema.optionalKey(Schema.String),
			targetServiceId: Schema.optionalKey(Schema.String),
			cycleServiceIds: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	),
	limitations: Schema.Struct({
		helperWriteMaxDepth: Schema.Number,
		unattributedWrites: Schema.Number,
		notes: Schema.Array(Schema.String),
	}),
})

const decodeScoreBaseline = Schema.decodeUnknownResult(ScoreReportBaselineSchema)
const decodeAuditBaseline = Schema.decodeUnknownResult(AuditReportSchema)

export type ParseBaselineOutcome =
	| { readonly ok: true; readonly report: ScoreReport }
	| { readonly ok: false; readonly message: string }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function parseBaselineReport(raw: unknown): ParseBaselineOutcome {
	if (!isPlainRecord(raw)) {
		return {
			ok: false,
			message:
				"Baseline JSON must be an object from audit:effect --score --json or audit:effect --json",
		}
	}

	if ("schemaVersion" in raw) {
		if (typeof raw.schemaVersion !== "number" || !Number.isFinite(raw.schemaVersion)) {
			return {
				ok: false,
				message: `Invalid baseline schemaVersion (expected numeric version ${SCORE_POLICY.schemaVersion}). Re-generate the baseline or pass a raw audit:effect --json report.`,
			}
		}
		if (raw.schemaVersion !== SCORE_POLICY.schemaVersion) {
			return {
				ok: false,
				message: `Unsupported baseline schemaVersion ${raw.schemaVersion} (expected ${SCORE_POLICY.schemaVersion}). Re-generate the baseline or pass a raw audit:effect --json report.`,
			}
		}
		const decoded = decodeScoreBaseline(raw)
		if (Result.isFailure(decoded)) {
			return {
				ok: false,
				message: `Invalid --score --json baseline: ${decoded.failure.message}`,
			}
		}
		const d = decoded.success
		return {
			ok: true,
			report: {
				schemaVersion: d.schemaVersion,
				action: d.action,
				headline: d.headline,
				scores: d.scores,
				stoppingRule: {
					canAutoStop: d.action === "stop",
					summary: "",
					checks: [],
				},
				hard: d.hard,
				advisory: {
					...d.advisory,
					context: {
						...d.advisory.context,
						retainedCoordinators: [],
					},
				},
				coverage: {
					...d.coverage,
					unattributedSample: [],
					topLayerWiringHubs: [],
					notes: [],
				},
				totalReasons: 0,
				reasons: [],
				trackedServices: d.trackedServices,
			},
		}
	}

	const decodedAudit = decodeAuditBaseline(raw)
	if (Result.isSuccess(decodedAudit)) {
		const auditData = decodedAudit.success
		return {
			ok: true,
			report: scoreAudit({
				files: auditData.files,
				services: auditData.services.map((s) => ({
					...s,
					implementations: [...s.implementations],
					accesses: [...s.accesses],
					...(s.provisions !== undefined ? { provisions: [...s.provisions] } : undefined),
				})),
				...(auditData.consumers !== undefined ? { consumers: [...auditData.consumers] } : undefined),
				writes: auditData.writes.map((w) => ({
					file: w.file,
					line: w.line,
					...(w.offset !== undefined ? { offset: w.offset } : undefined),
					table: w.table,
					operation: w.operation,
					...(w.owner !== undefined ? { owner: w.owner } : undefined),
					...(w.source !== undefined ? { source: w.source } : undefined),
					...(w.helper !== undefined ? { helper: w.helper } : undefined),
					...(w.callChain !== undefined ? { callChain: [...w.callChain] } : undefined),
				})),
				findings: auditData.findings,
				limitations: auditData.limitations,
			}),
		}
	}

	return {
		ok: false,
		message: `Baseline is neither a valid audit:effect --score --json report nor an audit:effect --json report: ${decodedAudit.failure.message}`,
	}
}

function formatSigned(value: number): string {
	return value > 0 ? `+${value}` : `${value}`
}

export function formatScoreReport(report: ScoreReport, displayLimit?: number): string {
	const lines: string[] = [
		`Action: ${report.action.toUpperCase()}  |  Overall: ${report.scores.overall}/100  |  Hard guardrails: ${report.scores.hard}/100 (${plural(report.hard.violationCount, "violation")})  |  Advisory: ${report.scores.advisory}/100  |  Coverage: ${report.coverage.confidence}`,
		report.headline,
		"",
		`Stopping rule (${report.stoppingRule.canAutoStop ? "AUTO-STOP MET" : report.action === "review" ? "REVIEW BEFORE STOPPING" : "NOT MET"}): ${report.stoppingRule.summary}`,
	]
	for (const check of report.stoppingRule.checks) {
		lines.push(
			`  [${check.passed ? "PASS" : "FAIL"}] ${check.label}: ${check.actual} (target: ${check.target})`,
		)
	}

	const otherRuleNote = report.hard.byRule.other > 0 ? `, other: ${report.hard.byRule.other}` : ""
	lines.push("")
	lines.push("Breakdown:")
	lines.push(
		`  Hard guardrails: ${report.hard.score}/100, ${plural(report.hard.violationCount, "violation")} (cycle: ${report.hard.byRule.cycle}, shared-write: ${report.hard.byRule["shared-write"]}, repository-dependency: ${report.hard.byRule["repository-dependency"]}, direct-storage: ${report.hard.byRule["direct-storage"]}, strict-split: ${report.hard.byRule.split}${otherRuleNote})`,
	)
	lines.push(
		`  Advisory health: ${report.advisory.score}/100 (-${plural(report.advisory.totalPenalty, "pt")})`,
	)
	lines.push(
		`    - Unmediated cross-domain table writes: ${plural(report.advisory.categories.directCrossDomainWrites.count, "table")} (-${report.advisory.categories.directCrossDomainWrites.cappedPenalty}/${report.advisory.categories.directCrossDomainWrites.cap} pts)`,
	)
	lines.push(
		`    - Near-threshold service hotspots: ${plural(report.advisory.categories.serviceHotspots.count, "service")} (-${report.advisory.categories.serviceHotspots.cappedPenalty} pts, shared ${report.advisory.categories.serviceHotspots.cap}-pt service cap)`,
	)
	lines.push(
		`    - Broad cross-domain sprawl: ${plural(report.advisory.categories.crossDomainCoupling.count, "service")} (-${report.advisory.categories.crossDomainCoupling.cappedPenalty} pts, shared ${report.advisory.categories.crossDomainCoupling.cap}-pt service cap)`,
	)
	lines.push(
		`    - Exempted collaboration/coordinators (0 pts): ${plural(report.advisory.context.sameDomainSharedTables, "same-domain shared table")}, ${plural(report.advisory.context.helperMediatedCrossDomainTables, "shared/owner-mediated cross-domain table")}, ${plural(report.advisory.context.retainedCoordinators.length, "cohesive/read-only coordinator")}`,
	)
	lines.push(
		`  Scan coverage (${report.coverage.confidence}): ${report.coverage.files} files, ${report.coverage.services} Effect keys (${report.coverage.servicesWithoutImplementation} without static impl), ${report.coverage.directLinks} direct links, ${report.coverage.provisionOnlyLinks} layer-provision-only links (${formatPercent(report.coverage.provisionOnlyShare)}), ${report.coverage.attributedWrites}/${report.coverage.totalWrites} writes attributed (${formatPercent(report.coverage.writeAttributionRate)}, ${report.coverage.unattributedWrites} unattributed)`,
	)

	if (report.comparison) {
		const cmp = report.comparison
		lines.push("")
		lines.push(
			`Baseline comparison (${cmp.verdict.toUpperCase()}) vs ${cmp.baselinePath}: ${cmp.summary}`,
		)
		lines.push(
			`  Deltas: overall ${formatSigned(cmp.deltas.overall)}, hard ${formatSigned(cmp.deltas.hard)} (${formatSigned(cmp.deltas.hardViolations)} violations), advisory ${formatSigned(cmp.deltas.advisory)}, cross-domain write tables ${formatSigned(cmp.deltas.directCrossDomainTables)}, hotspots ${formatSigned(cmp.deltas.serviceHotspots)}, sprawl ${formatSigned(cmp.deltas.crossDomainSprawl)}, cross-domain links ${formatSigned(cmp.deltas.crossDomainNonInfraLinks)}, bidirectional domain pairs ${formatSigned(cmp.deltas.bidirectionalDomainPairs)}, unattributed writes ${formatSigned(cmp.deltas.unattributedWrites)}, layer-only links ${formatSigned(cmp.deltas.provisionOnlyLinks)}`,
		)
		if (cmp.regressions.length > 0) {
			lines.push("  Regressions:")
			for (const item of cmp.regressions) {
				lines.push(`    - [${item.axis}] ${item.detail}`)
			}
		}
		if (cmp.improvements.length > 0) {
			lines.push("  Improvements:")
			for (const item of cmp.improvements) {
				lines.push(`    - [${item.axis}] ${item.detail}`)
			}
		}
		if (cmp.notes.length > 0) {
			lines.push("  Notes:")
			for (const item of cmp.notes) {
				lines.push(`    - [${item.axis}] ${item.detail}`)
			}
		}
	}

	const shown =
		displayLimit !== undefined ? report.reasons.slice(0, displayLimit) : report.reasons.slice(0, 10)
	if (shown.length > 0) {
		lines.push("")
		lines.push(`Ranked reasons (${shown.length} of ${report.totalReasons}):`)
		for (const reason of shown) {
			const pts = reason.points > 0 ? ` (-${plural(reason.points, "pt")})` : ""
			lines.push(`  [${reason.tier}/${reason.priority}] ${reason.subject}${pts}: ${reason.summary}`)
			if (reason.evidence.sites && reason.evidence.sites.length > 0) {
				const preview = reason.evidence.sites.slice(0, 3).join("; ")
				const extra =
					reason.evidence.sites.length > 3
						? ` (+${Num.subtract(reason.evidence.sites.length, 3)} more)`
						: ""
				lines.push(`    Evidence: ${preview}${extra}`)
			}
			lines.push(`    Next: ${reason.guidance}`)
			lines.push(`    Inspect: ${reason.evidence.followUpCommand}`)
		}
		if (report.totalReasons > shown.length) {
			lines.push(
				`  … and ${Num.subtract(report.totalReasons, shown.length)} more (pass --limit ${report.totalReasons} or --json to view all)`,
			)
		}
	} else {
		lines.push("")
		lines.push("Ranked reasons: none (no hard violations, advisory hotspots, or coverage warnings).")
	}

	if (report.advisory.context.retainedCoordinators.length > 0) {
		lines.push("")
		lines.push(
			`Retained coordinators (exploratory threshold met, 0 pts penalty): ${report.advisory.context.retainedCoordinators.map((c) => `${c.name} (${c.directDeps} deps, ${c.lines}L)`).join(", ")}`,
		)
	}

	return lines.join("\n")
}
