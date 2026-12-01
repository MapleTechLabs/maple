import {
	COMPLIANCE_FRAMEWORKS,
	type ComplianceEvidenceLink,
	type ComplianceFrameworkId,
	type ControlStatus,
} from "@maple/domain/compliance"
import type { ComplianceCoverage, ComplianceFrameworkSummary } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncData } from "foldkit"
import { AppRoute, hrefOf } from "../../../route"
import type { Controls, Model, Summary } from "./model"

// Pure readings of Compliance: the page's state, each status's words, and where evidence opens.

export const STATUS_LABEL = {
	passing: "Passing",
	failing: "Failing",
	no_evidence: "No evidence yet",
	not_covered: "Outside what Maple can see",
} satisfies Record<ControlStatus, string>

/** The same statuses in the few characters a phone's Status column has. */
export const STATUS_SHORT_LABEL = {
	passing: "Passing",
	failing: "Failing",
	no_evidence: "No evidence",
	not_covered: "Outside Maple",
} satisfies Record<ControlStatus, string>

export const FRAMEWORKS = COMPLIANCE_FRAMEWORKS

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

const dataOf = <A>(data: AsyncData.AsyncData<A, LoadFailure>): Option.Option<A> =>
	AsyncData.matchData(data, {
		onEmpty: () => Option.none(),
		onFailure: () => Option.none(),
		onData: (value) => Option.some(value),
	})

const failureOf = <A>(data: AsyncData.AsyncData<A, LoadFailure>): Option.Option<LoadFailure> =>
	AsyncData.matchData(data, {
		onEmpty: () => Option.none(),
		onFailure: (failure) => Option.some(failure),
		onData: () => Option.none(),
	})

/** Either read failing fails the page: the summary and the table are read together. */
export const screenOf = (model: Pick<Model, "summary" | "controls">): Screen =>
	Option.match(
		Option.orElse(failureOf(model.controls.data), () => failureOf(model.summary.data)),
		{
			onSome: failureScreen,
			onNone: () =>
				Option.match(
					Option.all({
						summary: dataOf(model.summary.data),
						controls: dataOf(model.controls.data),
					}),
					{
						onNone: (): Screen => ({ _tag: "Loading" }),
						onSome: ({ summary, controls }): Screen => ({ _tag: "Loaded", summary, controls }),
					},
				),
		},
	)

/** A framework's tally from the summary, for its tab. */
export const frameworkSummaryOf = (
	summary: Summary,
	framework: ComplianceFrameworkId,
): ComplianceFrameworkSummary | undefined =>
	Arr.findFirst(summary.frameworks, (entry) => entry.id === framework).pipe(Option.getOrUndefined)

/** Sources and settings not in place: what to set up for more evidence. */
export const missingCoverageOf = (summary: Summary): ReadonlyArray<ComplianceCoverage> =>
	Arr.filter(summary.coverage, (entry) => !entry.present)

/** Nothing connected and nothing configured: every control is waiting on a source. */
export const isNothingConnected = (summary: Summary): boolean =>
	!Arr.some(summary.coverage, (entry) => entry.present)

/** "12 of 40": controls with evidence of passing out of those Maple can speak to. */
export const readinessOf = (framework: ComplianceFrameworkSummary): string =>
	`${framework.passing} of ${framework.total - framework.notCovered}`

/** "3 resources" or "1 resource". */
export const resourcesLabel = (count: number): string => `${count} ${count === 1 ? "resource" : "resources"}`
