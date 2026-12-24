import { Number as Num, Clock, DateTime, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { SECURITY_AREAS, type SecurityArea } from "@maple/domain/security-findings"
import { ListSecurityFindingsOutput } from "@maple/mcp-outputs"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { truncate } from "../lib/format"
import { doc, type NextCall } from "../lib/tool-doc"
import {
	type AreaResult,
	codeArea,
	countBySeverity,
	dependencyArea,
	exposureArea,
	exposureCategories,
	type FindingFilters,
	matchesFilters,
	postureText,
	mcpRowOf,
	rankFindings,
	repositoryCoverage,
	repositoryServicesOf,
	runtimeArea,
	runtimeLabelOf,
	SEVERITY_FLOORS,
	STATUS_FILTERS,
	unreadRepository,
} from "@maple/backend-security/security/findings/rows"
import { cloudArea, devicesArea } from "@maple/backend-security/security/findings/rows-stored"
import {
	cloudStatusesOf,
	SecurityFindingsService,
} from "@maple/backend-security/security/SecurityFindingsService"
import { attackChainReasons } from "@maple/domain/security-telemetry"
import type { McpToolRegistrar } from "./types"

const TOOL = "list_security_findings"
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(24, 7), maxHours: Num.multiply(24, 30) })

type Output = typeof ListSecurityFindingsOutput.Type

const AREA_LABEL = {
	code: "Code audit",
	dependencies: "Dependencies",
	exposure: "Exposure",
	runtimes: "Runtimes",
	cloud: "Cloud",
	devices: "Devices",
} satisfies Record<SecurityArea, string>

/** The call's filters as next-call arguments, so a follow-up keeps what the user asked for. */
const filterArgs = (filters: Output["filters"]) => ({
	status: filters.status === "open" ? undefined : filters.status,
	severity: filters.severity,
	service: filters.service,
	repository: filters.repository,
})

const isFiltered = (filters: Output["filters"]): boolean =>
	filters.status !== "open" ||
	filters.severity !== undefined ||
	filters.service !== undefined ||
	filters.repository !== undefined

/** What a service or repository filter leaves out by construction, so an empty area is not read as clean. */
const filterNotes = (results: ReadonlyArray<AreaResult>, filters: FindingFilters): ReadonlyArray<string> => {
	const count = (area: SecurityArea) => results.find((result) => result.area === area)?.rows.length ?? 0
	const code = results.find((result) => result.area === "code")?.rows ?? []
	const unmapped = Arr.filter(code, (row) => row.services.length === 0).length
	const service =
		filters.service === undefined || unmapped === 0
			? []
			: [
					`${unmapped} code audit finding${unmapped === 1 ? " is" : "s are"} in a repository no production service is known to run (no service reports a commit of it), so the service filter leaves ${unmapped === 1 ? "it" : "them"} out.`,
				]
	const perService = Num.sum(
		Num.sum(Num.sum(count("exposure"), count("runtimes")), count("cloud")),
		count("devices"),
	)
	const repository =
		filters.repository === undefined || perService === 0
			? []
			: [
					`Exposure, runtime, cloud and device findings are per service, resource or device, not per repository: the repository filter leaves out all ${perService}. Filter by service for those.`,
				]
	return [...service, ...repository]
}

export function registerListSecurityFindingsTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "List Security Findings",
		description:
			"Security Center findings, worst first: code audit vulnerabilities (`code`), vulnerable lockfile packages (`dependencies`), " +
			"scanner probes services answered with a 2xx and who is scanning (`exposure`), outdated or CVE-affected runtimes (`runtimes`), " +
			"cloud provider findings (`cloud`) and failing device policies and device CVEs (`devices`). " +
			"No `area` gives an overview of every area set up; an `area` lists every finding with detail. " +
			"inspect_security_finding reads one finding or answers 'are we affected by CVE-...'.",
		parameters: Schema.Struct({
			area: P.optionalOneOf(
				SECURITY_AREAS,
				"Only this area, with every finding and its detail. Omit for the overview",
			),
			severity: P.optionalOneOf(
				SEVERITY_FLOORS,
				"Only findings at this severity or worse. Severity is the audit's or advisory's rating; a served secrets or .git probe is critical, other served probes high; a runtime takes its worst CVE, else medium past end of life, low when behind",
			),
			status: P.optionalOneOf(
				STATUS_FILTERS,
				"Triage state of code, dependency and cloud findings (default open). Telemetry and device findings are always current",
			),
			repository: P.optionalText("Only code and dependency findings of this repository (owner/name)"),
			service: P.service(
				"Only findings that reach this service (exact `service.name`); includes code and dependency findings of repositories it runs",
			),
			limit: P.limit({ default: 20, max: 200, noun: "findings" }),
			offset: P.offset({ max: 2000 }),
			...WINDOW.fields,
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "security:manage",
		phrases: ["Checking security findings", "Reading the Security Center"],
		handler: Effect.fn("McpTool.listSecurityFindings")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const window = { startTime: st, endTime: et }
			const findings = yield* SecurityFindingsService
			// A repository filter has nothing to keep in the per-service areas, so the overview skips them.
			const perService = (area: SecurityArea) => area !== "code" && area !== "dependencies"
			const wanted = (area: SecurityArea) =>
				params.area === undefined
					? params.repository === undefined || !perService(area)
					: params.area === area
			const skip = Effect.undefined
			const status = params.status ?? "open"
			// Code findings borrow the dependency scanner's repository-to-service join, so they read it too.
			const [codeRead, dependencyRead, exposure, runtimes, cloud, devices] = yield* Effect.all(
				[
					wanted("code") ? findings.readCode(tenant) : skip,
					wanted("dependencies") || wanted("code")
						? findings.readDependencies(tenant, { repository: params.repository, status })
						: skip,
					wanted("exposure") ? findings.readExposure(tenant, window) : skip,
					wanted("runtimes") ? findings.readRuntimes(tenant, window) : skip,
					wanted("cloud") ? findings.readCloud(tenant, cloudStatusesOf(status)) : skip,
					wanted("devices") ? findings.readDevices(tenant) : skip,
				],
				{ concurrency: 6 },
			)
			const filters: FindingFilters = {
				severity: params.severity,
				status,
				repository: params.repository,
				service: params.service,
			}
			// Cloud and devices join the overview once the org has them set up; asked for by name, they always show.
			const setUp = (result: AreaResult) =>
				params.area !== undefined ||
				(result.area !== "cloud" && result.area !== "devices") ||
				(result.state !== "not_enabled" && result.state !== "not_connected")
			const results = Arr.filter(
				[
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(codeRead), (codeRead) =>
							codeArea(codeRead, repositoryServicesOf(dependencyRead)),
						),
					),
					dependencyRead === undefined || !wanted("dependencies")
						? undefined
						: dependencyArea(dependencyRead),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(exposure), exposureArea)),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(runtimes), runtimeArea)),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(cloud), cloudArea)),
					Option.getOrUndefined(Option.map(Option.fromUndefinedOr(devices), devicesArea)),
				],
				(result): result is AreaResult => result !== undefined && setUp(result),
			)
			const matched = Arr.map(results, (result) =>
				Arr.filter(result.rows, (row) => matchesFilters(row, filters)),
			)
			const coverage = repositoryCoverage(codeRead, dependencyRead)
			// A repository never audited or scanned reads as empty, which is not the same as clear.
			const unread = Arr.map(results, (result, i) =>
				params.repository === undefined ||
				(matched[i]?.length ?? 0) > 0 ||
				(result.state !== "findings" && result.state !== "clear") ||
				(result.area !== "code" && result.area !== "dependencies")
					? undefined
					: unreadRepository(result.area, params.repository, coverage),
			)
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.security.area": params.area ?? "all",
				"result.rowCount": matched.flat().length,
			})
			const now = yield* Clock.currentTimeMillis
			return {
				generatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
				window,
				...Option.match(Option.fromUndefinedOr(params.area), {
					onNone: () => undefined,
					onSome: (area) => ({ areaFilter: area }),
				}),
				filters: {
					status: filters.status,
					...Option.match(Option.fromUndefinedOr(filters.severity), {
						onNone: () => undefined,
						onSome: (severity) => ({ severity }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.repository), {
						onNone: () => undefined,
						onSome: (repository) => ({ repository }),
					}),
				},
				areas: Arr.map(results, (result, i) => ({
					area: result.area,
					// Read areas say whether anything matched the call; the rest say why nothing was read.
					state:
						unread[i]?.state ??
						(result.state === "findings" || result.state === "clear"
							? (matched[i]?.length ?? 0) > 0
								? "findings"
								: "clear"
							: result.state),
					summary: result.summary,
					// Per severity, what the call's filters kept (open findings by default).
					counts: countBySeverity(matched[i] ?? []),
					matched: matched[i]?.length ?? 0,
				})),
				findings: Arr.map(
					rankFindings(matched.flat()).slice(params.offset, Num.sum(params.offset, params.limit)),
					mcpRowOf,
				),
				offset: params.offset,
				notes: [
					...Arr.flatMap(unread, (entry) => (entry === undefined ? [] : [entry.note])),
					...filterNotes(results, filters),
					...Arr.flatMap(results, (result) => result.notes),
				],
				...(params.area === undefined && coverage.length > 0
					? {
							repositories: Arr.filter(
								coverage,
								(row) =>
									params.repository === undefined ||
									Str.toLowerCase(row.repository) === Str.toLowerCase(params.repository),
							),
						}
					: undefined),
				...(params.area === "exposure" && exposure?._tag === "read"
					? {
							exposure: {
								categories: exposureCategories(exposure, params.service),
								sources: Arr.map(exposure.sources, (row) => ({
									address: row.clientAddress,
									requests: row.requests,
									signatures: row.signatures,
									scanner: row.scanner,
									userAgent: row.userAgent,
									lastSeen: DateTime.formatIso(row.lastSeen),
									stages: row.stages,
									agent: row.agent,
									attackChain: attackChainReasons(row),
								})),
							},
						}
					: undefined),
				...(params.area === "runtimes" && runtimes?._tag === "read"
					? {
							runtimes: Arr.map(runtimes.entries, (entry) => ({
								service: entry.row.service,
								environment: entry.row.environment,
								runtime: runtimeLabelOf(entry),
								posture: entry.posture.status,
								note: postureText(entry.posture),
								advisories: entry.advisories?.length ?? null,
								sdk:
									Arr.join(
										Arr.filter(
											[entry.row.sdkName, entry.row.sdkVersion],
											(part) => part !== "",
										),
										" ",
									) || entry.row.sdkLanguage,
							})),
						}
					: undefined),
			} satisfies Output
		}),
		render: (output) => {
			const matched = Arr.reduce(output.areas, 0, (n, area) => Num.sum(n, area.matched))
			const nextCalls: Array<NextCall> = []
			const codeState = output.areas.find((area) => area.area === "code")?.state
			const auditUnknown = codeState === "not_enabled" ? "not enabled" : "unknown"
			// Telemetry ids resolve over a window: hand inspect the one this listing read.
			const inspectArgs = (row: Output["findings"][number]) =>
				row.area === "exposure" || row.area === "runtimes"
					? { id: row.id, start_time: output.window.startTime, end_time: output.window.endTime }
					: { id: row.id }
			// Cloud and device findings have no inspect view: their pages in the dashboard have the detail.
			const worst = output.findings.find((row) => row.area !== "cloud" && row.area !== "devices")
			if (worst !== undefined)
				nextCalls.push(
					doc.next("inspect_security_finding", inspectArgs(worst), "the worst finding in full"),
				)
			if (output.areaFilter === undefined)
				nextCalls.push(
					...Arr.map(
						Arr.filter(output.areas, (area) => area.matched > 0),
						(area) =>
							doc.next(
								TOOL,
								{
									...filterArgs(output.filters),
									area: area.area,
									start_time: output.window.startTime,
									end_time: output.window.endTime,
								},
								`every ${area.area} finding`,
							),
					),
				)
			if (
				output.areaFilter === undefined &&
				Arr.some(output.repositories ?? [], (r) => r.audit !== null && r.audit.lastRunId !== null)
			)
				nextCalls.push(
					doc.next(
						"list_security_audit_runs",
						output.filters.repository === undefined
							? {}
							: { repository: output.filters.repository },
						"audit run history, coverage and spend",
					),
				)
			if (output.areaFilter === "exposure") {
				const exposed = output.findings.find((row) => row.area === "exposure")
				if (exposed !== undefined && exposed !== worst)
					nextCalls.push(
						doc.next(
							"inspect_security_finding",
							inspectArgs(exposed),
							"what that service answered, probe by probe",
						),
					)
			}

			return {
				title:
					output.areaFilter === undefined
						? "Security findings"
						: `Security findings: ${output.areaFilter}`,
				scope: [
					[
						"Status",
						Arr.some(
							output.areas,
							(area) =>
								area.area === "code" || area.area === "dependencies" || area.area === "cloud",
						)
							? output.filters.status === "all"
								? "any (code, dependency and cloud findings)"
								: `${output.filters.status} (code, dependency and cloud findings)`
							: undefined,
					],
					[
						"Severity",
						Option.getOrUndefined(
							Option.map(
								Option.fromUndefinedOr(output.filters.severity),
								(severity) => `${severity} or worse`,
							),
						),
					],
					["Service", output.filters.service],
					["Repository", output.filters.repository],
					[
						"Telemetry window (exposure, runtimes)",
						Arr.some(output.areas, (area) => area.area === "exposure" || area.area === "runtimes")
							? `${output.window.startTime} to ${output.window.endTime}`
							: undefined,
					],
				],
				blocks: [
					doc.table(
						[
							"Area",
							"State",
							"Critical",
							"High",
							"Medium",
							"Low",
							// The counts follow the filters; the summary always describes the whole area.
							isFiltered(output.filters) ? "Area summary (unfiltered)" : "Summary",
						],
						Arr.map(output.areas, (area) => [
							AREA_LABEL[area.area],
							area.state,
							String(area.counts.critical),
							String(area.counts.high),
							String(area.counts.medium),
							String(area.counts.low),
							area.summary,
						]),
					),
					...(output.findings.length === 0
						? [
								doc.text(
									matched === 0
										? "No finding matches the filters."
										: `offset ${output.offset} is past the last of the ${matched} matching findings; lower it.`,
								),
							]
						: [
								doc.heading("Findings, worst first"),
								doc.table(
									[
										"Severity",
										"Area",
										"Finding",
										"Where",
										"Status",
										"Detail",
										"Runs in",
										"ID",
									],
									Arr.map(output.findings, (row) => [
										row.severity,
										row.area,
										truncate(row.title, 140),
										truncate(row.location, 100),
										row.status,
										truncate(row.detail, 240),
										row.services.length === 0
											? row.area === "code"
												? "unknown"
												: ""
											: Arr.join(
													Arr.map(row.services, (s) =>
														s.environment === ""
															? s.service
															: `${s.service} (${s.environment})`,
													),
													", ",
												),
										row.id,
									]),
								),
							]),
					...(output.exposure === undefined
						? []
						: [
								doc.heading(
									output.filters.service === undefined
										? "Probe traffic by category"
										: `Probe traffic by category: ${output.filters.service}`,
								),
								doc.table(
									["Category", "Requests", "Answered 2xx", "Services", "Top paths"],
									Arr.map(output.exposure.categories, (c) => [
										c.label,
										String(c.requests),
										c.answered === null ? "n/a (ordinary pages)" : String(c.answered),
										String(c.services),
										Arr.join(c.topPaths, " "),
									]),
								),
								doc.heading("Busiest scanning sources (all services)"),
								doc.table(
									[
										"Address",
										"Requests",
										"Probe paths",
										"Scanner",
										"User agent",
										"Attack chain",
										"Last seen",
									],
									Arr.map(output.exposure.sources, (s) => [
										s.address,
										String(s.requests),
										String(s.signatures),
										s.scanner,
										truncate(s.userAgent, 80),
										s.attackChain === undefined || s.attackChain.length === 0
											? "no"
											: Arr.join(s.attackChain, "; "),
										s.lastSeen,
									]),
								),
							]),
					...(output.runtimes === undefined
						? []
						: [
								doc.heading("Every service's runtime"),
								doc.table(
									["Service", "Environment", "Runtime", "Posture", "Known CVEs", "SDK"],
									Arr.map(output.runtimes, (r) => [
										r.service,
										r.environment,
										r.runtime,
										r.note,
										r.advisories === null ? "not checked" : String(r.advisories),
										r.sdk,
									]),
								),
							]),
					...(output.repositories === undefined || output.repositories.length === 0
						? []
						: [
								doc.heading("Repositories"),
								doc.table(
									["Repository", "Code audit", "Latest audit run", "Dependency scan"],
									Arr.map(output.repositories, (r) => [
										r.repository,
										!r.auditReadable
											? auditUnknown
											: r.audit === null
												? "not set up"
												: `${r.audit.branch}${r.audit.enabled ? "" : " (disabled)"}`,
										r.audit === null
											? ""
											: r.audit.lastRunId === null
												? "never run"
												: `${r.audit.lastRunStatus} ${r.audit.lastRunAt?.slice(0, 16) ?? ""}${r.audit.lastRunStopReason === null ? "" : ` (${r.audit.lastRunStopReason})`}`,
										r.dependencyScan === null
											? "not connected"
											: r.dependencyScan.status === null
												? "never scanned"
												: `${r.dependencyScan.status} ${r.dependencyScan.at?.slice(0, 16) ?? ""} at ${r.dependencyScan.commit ?? ""}`,
									]),
								),
							]),
					...(output.notes.length === 0 ? [] : [doc.heading("Notes"), doc.list(output.notes)]),
				],
				...(Num.sum(output.offset, output.findings.length) < matched
					? {
							truncation: {
								shown: output.findings.length,
								total: matched,
								noun: `findings from #${Num.increment(output.offset)}`,
								next: doc.next(
									TOOL,
									{
										...filterArgs(output.filters),
										area: output.areaFilter,
										// The same window, so the next page ranks the same findings.
										start_time: output.window.startTime,
										end_time: output.window.endTime,
										offset: Num.sum(output.offset, output.findings.length),
										limit: output.findings.length,
									},
									"the next findings",
								),
							},
						}
					: undefined),
				next: nextCalls.slice(0, 4),
			}
		},
	})
}
