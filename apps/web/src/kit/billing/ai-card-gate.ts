import type { AiCardGate } from "@maple/domain/billing"
import { AppRoute, hrefOf } from "../../route/index"

// Where Maple AI starts, while it waits on billing (`PageContext.aiCardGate`): the notice a surface
// shows in place of its AI, and the link that takes a start button's place. The server refuses the
// same orgs (`aiCardGateOf`), so these only say so before anyone clicks.

export const BILLING_HREF = hrefOf(AppRoute.Settings({ search: { tab: "billing" } }))

export const AI_CARD_COPY = {
	trial: {
		title: "Add a card to turn on Maple AI",
		body: "Alerts, investigations, chat, code review and security audits start once a card is on file. Nothing is charged until your free trial ends.",
		action: "Add card",
		short: "Add card to use AI",
	},
	no_plan: {
		title: "Maple AI needs an active plan",
		body: "Subscribe to run alerts, investigations, chat, code review and security audits again.",
		action: "Subscribe",
		short: "Subscribe to use AI",
	},
} as const satisfies Record<AiCardGate, Readonly<Record<"title" | "body" | "action" | "short", string>>>
