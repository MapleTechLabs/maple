import type { ComplianceFrameworkId } from "@maple/domain/compliance"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import type { AppRoute } from "../../../route"
import type { PageContext, PageReturn } from "../../contract"
import { applySteps, keyed } from "../../kit/keyed-step"
import { ExportCsv, FetchControls, FetchSummary } from "./command"
import { type ExportState, Message, type Model, type Search } from "./model"

type Return = PageReturn<Model, Message>

export type SecurityComplianceRoute = Extract<AppRoute, { readonly _tag: "SecurityCompliance" }>

/** The framework the page shows: the URL's, else SOC 2. */
export const frameworkOf = (search: Search): ComplianceFrameworkId => search.framework ?? "soc2"

/** The summary across frameworks, then the shown framework's controls. */
const read = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return =>
	applySteps<Model, Message>(model, [
		keyed(
			model.summary,
			requestKey(context.orgId, "compliance.summary", {}),
			mode,
			(summary) => ({ summary }),
			(key) => FetchSummary({ key }),
		),
		keyed(
			model.controls,
			requestKey(context.orgId, "compliance.controls", { framework: model.framework }),
			mode,
			(controls) => ({ controls }),
			(key) => FetchControls({ key, framework: model.framework }),
		),
	])

export const init = (route: SecurityComplianceRoute, context: PageContext): Return =>
	read(
		{
			framework: frameworkOf(route.search),
			summary: Keyed.idle(),
			controls: Keyed.idle(),
			exportState: "idle",
		},
		context,
		"Load",
	)

/** Another framework from the URL: its controls load, the summary stays. */
export const routeChanged = (model: Model, route: SecurityComplianceRoute, context: PageContext): Return =>
	read({ ...model, framework: frameworkOf(route.search), exportState: "idle" }, context, "Load")

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match(message, {
		CompletedFetchSummary: ({ key, result }) => ({
			model: { ...model, summary: Keyed.accept(model.summary, key, result) },
		}),
		CompletedFetchControls: ({ key, result }) => ({
			model: { ...model, controls: Keyed.accept(model.controls, key, result) },
		}),
		ClickedRetry: () => read(model, context, "Supersede"),
		ClickedExport: (): Return =>
			model.exportState === "exporting"
				? { model }
				: {
						model: { ...model, exportState: "exporting" },
						commands: [ExportCsv({ framework: model.framework })],
					},
		CompletedExport: ({ isSaved }) => {
			const exportState: ExportState = isSaved ? "idle" : "failed"
			return { model: { ...model, exportState } }
		},
	})
