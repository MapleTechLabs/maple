// Baselines: the Foldkit Vercel card's HTML per state (the card under the header and its configure
// dialog), and the header's status line and actions, written while the Foldkit page still renders.
// The card draws several siblings; an Effect UI view has one root, so each baseline wraps them in a
// `display: contents` div, as the native card does (intended: a framework limit, no layout change).
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import * as FoldkitField from "@maple/views/ui/field"
import * as FoldkitRadioGroup from "@maple/views/ui/radio-group"
import { describe, expect, it } from "vitest"
import {
	initVercelConfigure,
	VERCEL_CONFIGURE_DIALOG_ID,
} from "../../../../page/infra-integrations/vercel/integration/vercel"
import type { VercelConfigureModel } from "../../../../page/infra-integrations/vercel/integration/vercel-schema"
import {
	vercelHeaderActions,
	vercelHeaderStatus,
} from "../../../../page/infra-integrations/vercel/integration/view-vercel"
import type { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, withDetailState } from "../detail/foldkit-model"
import {
	VERCEL_HEADER_STATES,
	VERCEL_STATES,
	type VercelCase,
	type VercelConfigureCase,
	type VercelHeaderCase,
} from "./vercel-states"

/** The dialog as the case leaves it, settled open (no opening transition frame). */
const configureOf = (model: Model, c: VercelConfigureCase): VercelConfigureModel => {
	const loaded = model.statuses.vercel.data
	const status = loaded._tag === "Success" ? loaded.data : null
	const base = initVercelConfigure(c.target, status)
	return {
		...base,
		dialog: FoldkitDialog.init(VERCEL_CONFIGURE_DIALOG_ID, "dialog", { isOpen: true }),
		confirm: FoldkitDialog.init("vercel-configure-confirm", "alert-dialog", {
			isOpen: c.isConfirmOpen === true,
		}),
		token: FoldkitField.init(c.token ?? ""),
		teams: c.teams ?? null,
		team: FoldkitRadioGroup.init(c.team),
		projects: c.projects ?? base.projects,
		draft: { ...base.draft, ...c.draft },
		projectQuery: c.projectQuery ?? "",
		error: c.error ?? null,
		isLookingUp: c.isLookingUp === true,
		isSaving: c.isSaving === true,
	}
}

const vercelFoldkitModelOf = (c: VercelCase): Model => {
	const entered = foldkitModelOf({
		integration: "vercel",
		statuses: c.status === undefined ? {} : { vercel: c.status },
		...(c.grants !== undefined && { grants: c.grants }),
	})
	const model: Model = {
		...entered,
		vercelCard: {
			...entered.vercelCard,
			isReapplying: c.isReapplying === true,
			configure: c.configure === undefined ? null : configureOf(entered, c.configure),
		},
	}
	return withDetailState(model, { ...(c.dialog !== undefined && { dialog: c.dialog }) })
}

const headerModelOf = (c: VercelHeaderCase): Model => {
	const entered = foldkitModelOf({
		integration: "vercel",
		statuses: { vercel: { ok: c.status } },
		...(c.grants !== undefined && { grants: c.grants }),
	})
	return { ...entered, vercelCard: { ...entered.vercelCard, isSyncing: c.isSyncing === true } }
}

describe("Vercel card baselines", () => {
	it.each(VERCEL_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>((h) =>
			h.div([h.Class("contents")], cardView(h, vercelFoldkitModelOf(c), "vercel", "UTC")),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/vercel-${name}.html`)
	})

	it.each(VERCEL_HEADER_STATES)("draws the header's %s", async (name, c) => {
		const model = headerModelOf(c)
		const html = await foldkitHtml<Message>((h) =>
			h.div(
				[h.Class("contents")],
				[vercelHeaderStatus(h, model, "UTC") ?? h.empty, ...vercelHeaderActions(h, model)],
			),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/vercel-header-${name}.html`)
	})
})
