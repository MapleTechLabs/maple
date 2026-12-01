// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AiCardGate } from "@maple/domain/billing"
import type { Html } from "@effect/ui/html"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { AI_CARD_COPY, BILLING_HREF } from "../../page/kit/billing/ai-card-gate"

// `AiCardAction` (Effect UI), as `page/kit/billing/ai-card-gate`'s `aiCardAction`.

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
