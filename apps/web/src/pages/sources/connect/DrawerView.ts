// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/sources/new` in onboarding's connect drawer (`host: "drawer"`), as
 * `page/onboarding/quick-start-drawer-view`: the sheet's header holds the source's mark, title (the
 * dialog's name) and trail, its panel the current step. The host draws the sheet around both.
 */
import type { Html } from "effect/ui/html"
import { titleId } from "@maple/views/kit/dialog.helpers"
import { DialogHeader, DialogPanel } from "@maple/views/kit/DialogView"
import { VStack } from "@maple/views/kit/Stack"
import type { ConnectProps, ConnectQueries } from "./def"
import type { ConnectMessage, ConnectModel } from "./messages"
import { StepBody, TitleContent } from "./view"

/** The connect drawer's id: its title names the sheet. */
export const CONNECT_DRAWER_ID = "onboarding-connect-drawer"

/**
 * The header and the panel, side by side in the host's sheet. An Effect UI component has one root, so
 * they sit in a `display: contents` div the Foldkit sheet did not have.
 */
export const DrawerView = (
	h: Html.H<ConnectMessage>,
	props: ConnectProps,
	model: ConnectModel,
	queries: ConnectQueries,
) =>
	h.div.class("contents").children(
		DialogHeader(h, "sheet", "pr-14").children(
			TitleContent(h, props, model, queries, titleId(CONNECT_DRAWER_ID)),
		),
		// Full height, so a short step's footer still sits on the sheet's bottom edge.
		DialogPanel(h, "sheet", CONNECT_DRAWER_ID, { className: "flex min-h-full flex-col" }).children(
			VStack(h, { grow: true, className: "@container/page" })
				.attr("data-connect-flow-scroll", "")
				.children(StepBody(h, props, model, queries)),
		),
	)
