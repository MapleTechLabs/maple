// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { COMPLIANCE_LINE, DPA_REQUEST_URL } from "../../page/kit/compliance-line"

// `ComplianceLine` (Effect UI), as `page/kit/compliance-line`'s `compliance`.

/** One quiet footnote under a plan picker (onboarding and billing compare). */
export const ComplianceLine = <M>(h: Html.H<M>) =>
	HStack(h, {
		gap: "1.5",
		justify: "center",
		wrap: true,
		className: "text-xs text-muted-foreground",
	}).children(
		Icon(h, "ShieldCheckIcon", { className: "size-3.5" }),
		h.span.children(COMPLIANCE_LINE),
		h.span.attr("aria-hidden", "true").children("·"),
		TextLink(h, { href: DPA_REQUEST_URL }).children("Request the DPA"),
	)
