import {
	COMPLIANCE_FRAMEWORKS,
	type ComplianceEvidenceLink,
	type CisEvidence,
	type ComplianceFrameworkId,
	type ComplianceReadSource,
	type ControlStatus,
	READ_SOURCE_OF_COVERAGE,
} from "@maple/domain/compliance"
import type {
	ComplianceControlsResponse,
	ComplianceCoverage,
	ComplianceFrameworkSummary,
	ComplianceSummaryResponse,
} from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"

export type Summary = ComplianceSummaryResponse
export type Controls = ComplianceControlsResponse

// Pure readings of Compliance (moved from the Foldkit page): the page's state, each status's words, and where evidence opens.

export const STATUS_LABEL = {
	passing: "Passing",
	failing: "Failing",
	no_evidence: "No evidence yet",
	unknown: "Unknown",
	not_covered: "Outside what Maple can see",
} satisfies Record<ControlStatus, string>

/** The same statuses in the few characters a phone's Status column has. */
export const STATUS_SHORT_LABEL = {
	passing: "Passing",
	failing: "Failing",
	no_evidence: "No evidence",
	unknown: "Unknown",
	not_covered: "Outside Maple",
} satisfies Record<ControlStatus, string>

export const FRAMEWORKS = COMPLIANCE_FRAMEWORKS

/** A read the evaluation makes, as the page names it. */
export const READ_SOURCE_LABEL = {
	cloud: "Cloud accounts",
	dependencies: "Dependencies",
	devices: "Devices",
	code: "Code audit",
	settings: "Settings",
	telemetry: "Telemetry",
} satisfies Record<ComplianceReadSource, string>

export const readSourcesLabel = (sources: ReadonlyArray<ComplianceReadSource>): string =>
	Arr.join(
		Arr.map(sources, (source) => READ_SOURCE_LABEL[source]),
		", ",
	)

/** Why CIS AWS shows no evidence while Security Hub is on; none once v3.0.0 results arrive. */
export const CIS_EVIDENCE_NOTE = {
	found: undefined,
	earlier_versions_only:
		"Security Hub reports only CIS AWS v1.2.0 or v1.4.0 results. Those versions number their recommendations differently, so they are not read as v3.0.0 evidence. Enable the CIS AWS Foundations Benchmark v3.0.0 standard in Security Hub.",
	no_control_results:
		"Security Hub sends no consolidated control results, so no result names a CIS recommendation. Turn on consolidated control findings in Security Hub's settings.",
	not_enabled:
		"Security Hub control results arrive, but none name a CIS AWS v3.0.0 recommendation. Enable the CIS AWS Foundations Benchmark v3.0.0 standard in Security Hub.",
} satisfies Record<CisEvidence, string | undefined>

export const frameworkHref = (framework: ComplianceFrameworkId): string =>
	hrefOf(AppRoute.SecurityCompliance({ search: framework === "soc2" ? {} : { framework } }))

/** Where an evidence item opens: its source's own page, at the finding when that page has an address. */
export const evidenceHref = (link: ComplianceEvidenceLink): string => {
	switch (link._tag) {
		case "code":
			return hrefOf(
				AppRoute.SecurityFinding({ targetId: link.targetId, fingerprint: link.fingerprint }),
			)
		case "dependency":
			return hrefOf(AppRoute.SecurityDependencies({ search: { repo: link.repositoryId } }))
		case "exposure":
			return hrefOf(AppRoute.SecurityExposure())
		case "runtimes":
			return hrefOf(AppRoute.SecurityRuntimes())
		case "cloud":
			return hrefOf(
				AppRoute.SecurityCloudFinding({
					search: {
						connection: link.connectionId,
						region: link.region,
						source: link.source,
						id: link.findingId,
					},
				}),
			)
		case "devices":
			return hrefOf(AppRoute.SecurityDevices())
	}
}

export type Screen =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Forbidden" }>
	| Readonly<{ _tag: "Disabled" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; summary: Summary; controls: Controls }>

const failureScreen = (failure: LoadFailure): Screen =>
	failure.code === "integration_forbidden"
		? { _tag: "Forbidden" }
		: failure.code === "compliance_disabled"
			? { _tag: "Disabled" }
			: { _tag: "Failed", failure }

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

const failureOf = <A>(read: Read<A>): Option.Option<LoadFailure> =>
	AsyncResult.matchWithError(read, {
		onInitial: () => Option.none(),
		onSuccess: () => Option.none(),
		onError: Option.some,
		onDefect: (defect) => Option.some(toLoadFailure(defect)),
	})

const dataOf = <A>(read: Read<A>): Option.Option<A> =>
	AsyncResult.isSuccess(read) ? Option.some(read.value) : Option.none()

/** Either read failing fails the page: the summary and the table are read together. */
export const screenOf = (summary: Read<Summary>, controls: Read<Controls>): Screen =>
	Option.match(
		Option.orElse(failureOf(controls), () => failureOf(summary)),
		{
			onSome: failureScreen,
			onNone: () =>
				Option.match(Option.all({ summary: dataOf(summary), controls: dataOf(controls) }), {
					onNone: (): Screen => ({ _tag: "Loading" }),
					onSome: (loaded): Screen => ({ _tag: "Loaded", ...loaded }),
				}),
		},
	)

/** A framework's tally from the summary, for its tab. */
export const frameworkSummaryOf = (
	summary: Summary,
	framework: ComplianceFrameworkId,
): ComplianceFrameworkSummary | undefined =>
	Arr.findFirst(summary.frameworks, (entry) => entry.id === framework).pipe(Option.getOrUndefined)

/** Sources and settings not in place: what to set up for more evidence. An unread source's row is no advice. */
export const missingCoverageOf = (summary: Summary): ReadonlyArray<ComplianceCoverage> =>
	Arr.filter(
		summary.coverage,
		(entry) => !entry.present && !summary.unavailable.includes(READ_SOURCE_OF_COVERAGE[entry.key]),
	)

/** Nothing connected and nothing configured. A source that could not be read may well be connected. */
export const isNothingConnected = (summary: Summary): boolean =>
	summary.unavailable.length === 0 && !Arr.some(summary.coverage, (entry) => entry.present)

/** "12 of 40": controls with evidence of passing out of those Maple can speak to. */
export const readinessOf = (framework: ComplianceFrameworkSummary): string =>
	`${framework.passing} of ${Num.subtract(framework.total, framework.notCovered)}`

/** "3 resources" or "1 resource". */
export const resourcesLabel = (count: number): string => `${count} ${count === 1 ? "resource" : "resources"}`
