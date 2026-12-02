// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Each audit platform's mark (Effect UI), as `page/security/kit/audit-brands`: the sources panel's, the list's and the detection editor's. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { providerBrand } from "../../../page/security/kit/audit-brands"
import { providerLabel } from "../../../page/security/kit/audit-labels"

/** The platform's bare mark, tinted like its plate. */
export const ProviderMark = <M>(h: Html.H<M>, provider: string, size = 14) => {
	const brand = providerBrand(provider)
	return h.span
		.attrs({
			"aria-hidden": "true",
			class: cn("inline-flex shrink-0", brand.iconClassName),
			style: brand.iconClassName === undefined ? styleText({ color: brand.accent }) : undefined,
		})
		.children(Icon(h, brand.icon, { size }))
}

/** The platform's mark beside its name. */
export const ProviderName = <M>(h: Html.H<M>, provider: string) =>
	HStack(h, { gap: "2", align: "center", className: "min-w-0" }).children(
		ProviderMark(h, provider),
		Typography(h, { truncate: true }).children(providerLabel(provider)),
	)
