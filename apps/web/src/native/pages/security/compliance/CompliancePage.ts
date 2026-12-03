// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/security/compliance` (Effect UI): one framework's controls read against the org's findings and
 * setup. Readiness, not an audit. The URL holds the framework; the export saves the same rows as CSV.
 */
import { ComplianceFrameworkId } from "@maple/domain/compliance"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SecurityComplianceSearch } from "../../../../route/search"
import { appRequestsLayer, CloseRailSheet } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { ReadComplianceControls, ReadComplianceSummary } from "../../../queries/security-compliance"
import { PlaceholderRows } from "../Parts"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import { screenOf } from "./derive"
import { ComplianceMessage as Msg, ExportComplianceCsv, RetryCompliance } from "./messages"
import { Disabled, type ExportShown, Forbidden, LoadedBody } from "./view"

export const ComplianceProps = nativePageProps({ search: SecurityComplianceSearch })
type ComplianceProps = typeof ComplianceProps.Type

/** The framework the page shows: the URL's, else SOC 2. */
export const frameworkOf = (props: Pick<ComplianceProps, "search">): ComplianceFrameworkId =>
	props.search.framework ?? "soc2"

const ComplianceModel = Schema.Struct({
	exportState: Schema.Literals(["idle", "exporting", "failed"]),
	/** The framework the last export was for: another framework from the URL starts idle. */
	exportFramework: Schema.NullOr(ComplianceFrameworkId),
})

const ComplianceDef = Html.component({
	name: "SecurityCompliancePage",
	props: ComplianceProps,
	model: ComplianceModel,
	message: Msg,
	queries: {
		summary: { query: ReadComplianceSummary, args: ({ props }) => ({ orgId: props.context.orgId }) },
		controls: {
			query: ReadComplianceControls,
			args: ({ props }) => ({ orgId: props.context.orgId, framework: frameworkOf(props) }),
		},
	},
})

type ComplianceModel = typeof ComplianceModel.Type

const exportShown = (model: ComplianceModel, framework: ComplianceFrameworkId): ExportShown =>
	model.exportFramework === framework ? model.exportState : "idle"

export const CompliancePageNoDeps = ComplianceDef.make({
	init: ($) => $.set({ exportState: "idle", exportFramework: null }),
	update: {
		ClickedRetry: ($) => $.run(RetryCompliance.make({})),
		ClickedExport: ($) => {
			const framework = frameworkOf($.props)
			return exportShown($.model, framework) === "exporting"
				? $.model
				: $.evolve({ exportState: "exporting", exportFramework: framework }).run(
						ExportComplianceCsv.make({ framework }),
					)
		},
		CompletedExport: ($, { isSaved }) => $.evolve({ exportState: isSaved ? "idle" : "failed" }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: () => [reportBreadcrumbs(breadcrumbsOf("compliance")), reportRails(SECURITY_RAIL)],
	view: (h, model) => {
		const frame = {
			source: "compliance",
			...securityRailFlags(h.props.context),
			rails: railSheetsOf(h.props, Msg.ClosedRailSheet()),
		} as const
		const framework = frameworkOf(h.props)
		const screen = screenOf(h.queries.summary, h.queries.controls)
		switch (screen._tag) {
			case "Loading":
				return SecurityLayout(h, frame, [PlaceholderRows(h, 8)])
			case "Forbidden":
				return SecurityLayout(h, frame, [Forbidden(h)])
			case "Disabled":
				return SecurityLayout(h, frame, [Disabled(h)])
			case "Failed":
				return SecurityLayout(h, frame, [
					ErrorState(h, {
						failure: screen.failure,
						title: "Couldn't load compliance readiness",
						onRetry: Msg.ClickedRetry(),
					}),
				])
			case "Loaded":
				return SecurityLayout(
					h,
					frame,
					LoadedBody(h, {
						framework,
						summary: screen.summary,
						controls: screen.controls,
						isRefetching: AsyncResult.isSuccess(h.queries.controls) && h.queries.controls.waiting,
						exportState: exportShown(model, framework),
					}),
				)
		}
	},
})

/** The page with its queries and writes. */
export const CompliancePage = CompliancePageNoDeps.pipe(
	Component.provide([
		ReadComplianceSummary.layer,
		ReadComplianceControls.layer,
		RetryCompliance.layer,
		ExportComplianceCsv.layer,
		...appRequestsLayer,
	]),
)
