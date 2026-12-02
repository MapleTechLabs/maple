// Baselines: the Foldkit integrations page's shared detail pieces, per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { button } from "@maple/views/ui/button"
import { skeletonBlock } from "@maple/views/ui/skeleton"
import { typography } from "@maple/views/ui/typography"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { AsyncData } from "foldkit"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { LinearIntegrationStatus } from "@maple/domain/http"
import { catalogEntry } from "../../../../page/integrations/catalog"
import type { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { connectButton } from "../../../../page/integrations/view"
import { integrationHeader } from "../../../../page/integrations/view-header"
import {
	connectedIntegrationCard,
	disconnectButton,
	integrationActions,
	integrationAlertNotice,
	integrationErrorNotice,
	integrationStatusCard,
} from "../../../../page/integrations/view-integration-card"
import { statusBadge } from "../../../../page/kit/status-badge"
import { LINEAR_CONNECTED } from "../fixture-data"
import { foldkitModelOf } from "./foldkit-model"
import {
	CARD_STATES,
	type CardCase,
	FAILURE,
	HEADER_STATES,
	type HeaderCase,
	STATUS_CARD_STATES,
	type StatusCardCase,
} from "./piece-states"

type H = HtmlBuilder<Message>

const headerModel = (c: HeaderCase): Model => {
	const model = foldkitModelOf({
		integration: c.integration,
		statuses: c.statuses,
		...(c.grants !== undefined && { grants: c.grants }),
	})
	return c.isStarting === true ? { ...model, connect: { ...model.connect, isStarting: true } } : model
}

const header = (h: H, c: HeaderCase) => {
	const model = headerModel(c)
	return integrationHeader(
		h,
		model,
		catalogEntry(c.integration),
		{
			connect: connectButton(h, model, c.integration),
			actions:
				c.hasAction === true
					? [button(h, { size: "sm", variant: "outline" }, ["Sync now"])]
					: undefined,
			statusLine:
				c.hasStatusLine === true
					? typography(h, { size: "xs", tone: "muted" }, ["Custom line"])
					: undefined,
		},
		"UTC",
	)
}

// The dialog settled open, as the kit's dialog baselines draw it: `ClickedDisconnect` would catch its
// opening transition (`data-starting-style`), a frame no one sees.
const cardModel = (c: CardCase): Model => {
	const model = foldkitModelOf({ integration: "linear", statuses: { linear: { ok: LINEAR_CONNECTED } } })
	return c.dialog === undefined
		? model
		: {
				...model,
				disconnect: {
					dialog: FoldkitDialog.init("integration-disconnect", "alert-dialog", { isOpen: true }),
					isPending: c.dialog === "pending",
				},
			}
}

const card = (h: H, c: CardCase) => {
	const model = cardModel(c)
	return connectedIntegrationCard(h, model, {
		integration: c.integration,
		brand: { icon: "LinearIcon", accent: "var(--chart-1)" },
		title: "Linear",
		...(c.titleClassName !== undefined && { titleClassName: c.titleClassName }),
		badge: c.hasBadge ? statusBadge(h, "connected") : null,
		...(c.titleWraps !== undefined && { titleWraps: c.titleWraps }),
		summary: c.hasSummary ? ["Maple opens one issue per rule."] : null,
		...(c.summaryLayout !== undefined && { summaryLayout: c.summaryLayout }),
		notice:
			c.notice === "alert"
				? integrationAlertNotice(h, "Linear rejected Maple's access.")
				: c.notice === "error"
					? integrationErrorNotice(h, "Last error: ", "token expired")
					: null,
		...(c.hasBody === true && { body: [typography(h, { size: "xs" }, ["Workspace Acme"])] }),
		actions: integrationActions(h, [disconnectButton(h, model)]),
		...(c.actionsAtEnd !== undefined && { actionsAtEnd: c.actionsAtEnd }),
		...(c.hasAfterActions === true && { afterActions: [typography(h, { size: "xs" }, ["Panel"])] }),
		...(c.contentGap !== undefined && { contentGap: c.contentGap }),
		...(c.hasTable === true && { table: typography(h, { size: "xs" }, ["Table"]) }),
		...(c.hasFooter === true && { footer: typography(h, { size: "xs" }, ["Footer"]) }),
	})
}

const statusSlot = (c: StatusCardCase): Keyed<LinearIntegrationStatus, LoadFailure> => ({
	key: null,
	data:
		c.answer === "loading"
			? AsyncData.Loading()
			: c.answer === "failed"
				? AsyncData.Failure({ error: FAILURE })
				: c.answer === "ok"
					? AsyncData.Success({ data: LINEAR_CONNECTED })
					: AsyncData.Stale({ data: LINEAR_CONNECTED, error: FAILURE }),
})

const statusCard = (h: H, c: StatusCardCase) =>
	integrationStatusCard(h, statusSlot(c), {
		name: "linear",
		failureTitle: "Couldn't load the Linear integration",
		render: (status) => typography(h, { size: "xs" }, [status.workspaceName ?? ""]),
		...(c.customLoading === true && { loading: () => skeletonBlock(h, { height: "48" }) }),
		...(c.stale !== undefined && { stale: c.stale }),
	})

describe("integration detail piece baselines", () => {
	it.each(HEADER_STATES)("header %s", async (name, c) => {
		await expect(await foldkitHtml<Message>((h) => header(h, c))).toMatchFileSnapshot(
			`__parity__/header-${name}.html`,
		)
	})
	it.each(CARD_STATES)("card %s", async (name, c) => {
		await expect(await foldkitHtml<Message>((h) => card(h, c))).toMatchFileSnapshot(
			`__parity__/card-${name}.html`,
		)
	})
	it.each(STATUS_CARD_STATES)("status card %s", async (name, c) => {
		await expect(await foldkitHtml<Message>((h) => statusCard(h, c))).toMatchFileSnapshot(
			`__parity__/status-${name}.html`,
		)
	})
})
