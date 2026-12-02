// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AiCardGate } from "@maple/domain/billing"
import type { Html } from "@effect/ui/html"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { AI_CARD_COPY, BILLING_HREF } from "../../page/kit/billing/ai-card-gate"

// `AiCardAction` and `AiCardNotice` (Effect UI), as `page/kit/billing/ai-card-gate`'s `aiCardAction`
// and `aiCardNotice`.

/** The link in an AI start button's place ("Add card to use AI"), its tooltip saying why. */
export const AiCardAction = <M>(
	h: Html.H<M>,
	gate: AiCardGate,
	options: Readonly<{ size?: "sm" | "xs" | undefined }> = {},
) =>
	LinkButton(h, { size: options.size ?? "sm", variant: "outline", href: BILLING_HREF }, [
		Icon(h, "CreditCardIcon"),
		AI_CARD_COPY[gate].short,
	]).attr("title", AI_CARD_COPY[gate].body)

/** The callout that takes an AI start's place while the org has no card: why, and the link to add one. */
export const AiCardNotice = <M>(
	h: Html.H<M>,
	gate: AiCardGate,
	options: Readonly<{ className?: string | undefined; size?: "sm" | undefined }> = {},
) =>
	Alert(h, { variant: "info", role: "status", size: options.size, className: options.className }).children(
		Icon(h, "CreditCardIcon"),
		AlertTitle(h, "text-foreground").children(AI_CARD_COPY[gate].title),
		AlertDescription(h).children(AI_CARD_COPY[gate].body),
		AlertAction(h).children(
			LinkButton(h, { size: "sm", href: BILLING_HREF }, [AI_CARD_COPY[gate].action]),
		),
	)
