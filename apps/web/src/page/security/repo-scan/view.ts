import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { errorState } from "@maple/views/ui/error-state"
import { vstack } from "@maple/views/ui/stack"
import type { PageViewInputs } from "../../contract"
import { securityLayout, securityRailFlags } from "../kit/layout"
import { typography } from "@maple/views/ui/typography"
import { pageStateOf, scanAvailableOf } from "./derive"
import { Message, type Model } from "./model"
import { findingsSection } from "./view-findings"
import { repositoriesPanel } from "./view-repositories"
import { findingSheet } from "./view-sheet"
import { disabled, footnote, notConnected, repoScanLoading } from "./view-states"

// The Secrets and Infrastructure as code pages inside the Security frame: the repositories and
// their latest scans, then the findings of the page's kind.

type H = HtmlBuilder<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const FAILED_TITLE = {
	secret: "Couldn't load secret scans",
	misconfiguration: "Couldn't load infrastructure scans",
} as const

const body = (h: H, model: Model, clock: Clock): ReadonlyArray<Html> => {
	const state = pageStateOf(model)
	switch (state._tag) {
		case "Disabled":
			return [disabled(h, model.kind)]
		case "Loading":
			return repoScanLoading(h)
		case "Failed":
			return [
				errorState(h, {
					failure: state.failure,
					title: FAILED_TITLE[model.kind],
					onRetry: Message.ClickedRetry(),
				}),
			]
		case "NotConnected":
			return [notConnected(h, model.kind)]
		case "Ready":
			return [
				vstack(h, { gap: "4" }, [
					...(scanAvailableOf(model)
						? []
						: [
								typography(h, { size: "sm", tone: "warning", as: "p" }, [
									"Repository scans do not run on this deployment, so these results are not updated.",
								]),
							]),
					repositoriesPanel(h, model, state.repositories, clock),
					findingsSection(h, model, state, clock),
					footnote(h, model.kind),
				]),
			]
	}
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const clock: Clock = { nowMs: model.nowMs, timeZone: inputs.context.timeZone }
	return securityLayout(
		h,
		{
			...securityRailFlags(inputs.context),
			source: model.kind === "secret" ? "secrets" : "iac",
			overlay: [findingSheet(h, model, clock)],
		},
		body(h, model, clock),
	)
})
