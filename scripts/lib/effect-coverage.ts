import type { Access, Factory, Site } from "./effect-audit-scan.ts"

// What the score does not measure. A reviewed baseline holds today's offenders: a new or growing one
// fails --check, an improved or removed one is only reported, so a cleanup never has to edit the baseline.

/** A plain factory this long needs a baseline entry. Services have their own review window at 900. */
export const LARGE_FACTORY_LINES = 700
/** Lines a baseline factory may grow before the check fails. */
const FACTORY_GROWTH_LINES = 25

interface FactoryBaseline {
	/** `file#name`. A factory that moved is still matched by name. */
	readonly id: string
	readonly lines: number
	readonly reason: string
}

interface OptionalReadEntry {
	readonly service: string
	/** The reading workspace, e.g. `packages/backend-core`. */
	readonly from: string
	readonly reads: number
	readonly reason: string
}

export interface CoverageBaseline {
	readonly factories: ReadonlyArray<FactoryBaseline>
	/** Absence is a deliberate, safe state. Never counts as an offender. */
	readonly reviewedOptionalReads: ReadonlyArray<OptionalReadEntry>
	/** Absence silently skips domain work, so a root that forgets the layer fails quietly. */
	readonly optionalReads: ReadonlyArray<OptionalReadEntry>
}

interface OptionalRead extends Site {
	readonly service: string
	readonly from: string
}

export interface CoverageReport {
	readonly factoriesScanned: boolean
	readonly offenders: ReadonlyArray<string>
	readonly failures: ReadonlyArray<string>
	readonly improvements: ReadonlyArray<string>
	readonly reviewedOptionalReads: number
}

const workspaceOf = (file: string) => file.split("/").slice(0, 2).join("/")
const nameOf = (id: string) => id.slice(id.lastIndexOf("#") + 1)

// Platform bindings and cluster wakes are declared in backend-platform or infra, so the path separates them.
const DOMAIN_SERVICE = /^(?:packages\/backend-(?!platform\/|testing\/)[^/]+|apps\/[^/]+\/src\/services)\//

/** Each `Effect.serviceOption` or `Context.getOption` site that reads a domain service. */
export const optionalDomainReads = (accesses: ReadonlyArray<Access>): ReadonlyArray<OptionalRead> => {
	const sites = new Map<string, OptionalRead>()
	for (const { via, target, file, line } of accesses) {
		if ((via !== "serviceOption" && via !== "getOption") || !DOMAIN_SERVICE.test(target)) continue
		// A factory shared by two services reports the same site once per owner.
		sites.set(`${file}:${line}#${target}`, {
			service: nameOf(target),
			from: workspaceOf(file),
			file,
			line,
		})
	}
	return [...sites.values()]
}

const usedBy = ({ usedBy: services }: Factory) =>
	services.length === 1 ? `, used by ${nameOf(services[0] ?? "")}` : ""

const reviewFactories = (factories: ReadonlyArray<Factory>, baseline: ReadonlyArray<FactoryBaseline>) => {
	const offenders: string[] = []
	const failures: string[] = []
	const improvements: string[] = []
	const ids = new Set(factories.map(({ id }) => id))
	const known = new Map(baseline.map((entry) => [entry.id, entry]))
	const moved = new Map(baseline.filter(({ id }) => !ids.has(id)).map((entry) => [nameOf(entry.id), entry]))
	const matched = new Set<string>()
	for (const factory of factories.toSorted((a, b) => b.lines - a.lines)) {
		const where = `${factory.name} (${factory.lines} lines${usedBy(factory)}) at ${factory.file}:${factory.line}`
		const entry = known.get(factory.id) ?? moved.get(factory.name)
		if (entry === undefined || matched.has(entry.id)) {
			failures.push(`new large factory: ${where}. Keep it under ${LARGE_FACTORY_LINES} lines.`)
			continue
		}
		matched.add(entry.id)
		offenders.push(`large factory: ${where}`)
		if (factory.lines > entry.lines + FACTORY_GROWTH_LINES)
			failures.push(`large factory grew from ${entry.lines} lines: ${where}`)
		else if (factory.lines < entry.lines)
			improvements.push(`${factory.name} is down from ${entry.lines} to ${factory.lines} lines`)
	}
	for (const { id } of baseline)
		if (!matched.has(id))
			improvements.push(
				`${nameOf(id)} is gone or under ${LARGE_FACTORY_LINES} lines; drop its baseline entry`,
			)
	return { offenders, failures, improvements }
}

const reviewOptionalReads = (reads: ReadonlyArray<OptionalRead>, baseline: CoverageBaseline) => {
	const offenders: string[] = []
	const failures: string[] = []
	const improvements: string[] = []
	const key = (entry: { readonly service: string; readonly from: string }) =>
		`${entry.service} from ${entry.from}`
	const found = new Map<string, OptionalRead[]>()
	for (const read of reads) found.set(key(read), [...(found.get(key(read)) ?? []), read])
	const entries = new Map(
		[...baseline.reviewedOptionalReads, ...baseline.optionalReads].map((entry) => [key(entry), entry]),
	)
	for (const [name, sites] of found) {
		const allowed = entries.get(name)?.reads ?? 0
		if (sites.length <= allowed) continue
		const where = sites.map(({ file, line }) => `${file}:${line}`).join(", ")
		failures.push(
			`optional read of a domain service: ${name}, ${sites.length} sites (${allowed} reviewed) at ${where}. Require the service, or review it in scripts/lib/effect-coverage-baseline.ts.`,
		)
	}
	for (const entry of baseline.optionalReads) {
		const count = found.get(key(entry))?.length ?? 0
		if (count > 0)
			offenders.push(`optional read: ${key(entry)} (${count === 1 ? "1 site" : `${count} sites`})`)
	}
	for (const [name, entry] of entries) {
		const count = found.get(name)?.length ?? 0
		if (count < entry.reads)
			improvements.push(
				`optional reads of ${name} are down from ${entry.reads} to ${count}; update the entry`,
			)
	}
	return { offenders, failures, improvements }
}

const UNCHECKED_FACTORIES =
	"large factories were not checked: this snapshot predates them. Save a new one with --json."

export const reviewCoverage = (
	input: {
		readonly factories?: ReadonlyArray<Factory> | undefined
		readonly accesses: ReadonlyArray<Access>
	},
	baseline: CoverageBaseline,
): CoverageReport => {
	// A snapshot saved before factories were collected says nothing about them, so it cannot pass.
	const factories =
		input.factories === undefined
			? { offenders: [], failures: [UNCHECKED_FACTORIES], improvements: [] }
			: reviewFactories(input.factories, baseline.factories)
	const reads = reviewOptionalReads(optionalDomainReads(input.accesses), baseline)
	return {
		factoriesScanned: input.factories !== undefined,
		offenders: [...factories.offenders, ...reads.offenders],
		failures: [...factories.failures, ...reads.failures],
		improvements: [...factories.improvements, ...reads.improvements],
		reviewedOptionalReads: baseline.reviewedOptionalReads.length,
	}
}

const SCOPE =
	"Scope: the score covers Effect service factories and Postgres table writes only. It does not measure plain factories, optional service reads or package dependencies."

export const formatCoverage = (report: CoverageReport): string => {
	const list = (title: string, items: ReadonlyArray<string>) =>
		items.length === 0 ? [] : [`${title} (${items.length}):`, ...items.map((item) => `  ${item}`)]
	return [
		SCOPE,
		...list("Known offenders outside the score", report.offenders),
		...list("New, grown or unchecked", report.failures),
		...list("Improved since the baseline (never fails)", report.improvements),
	].join("\n")
}
