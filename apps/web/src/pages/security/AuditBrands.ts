// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Each audit platform's mark (Effect UI), the sources panel's, the list's and the detection editor's. */
import type { Html } from "effect/ui/html"
import { AuditTrailProvider } from "@maple/domain/audit-trail"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { Schema } from "effect"
import type { IntegrationBrand } from "../../kit/integration-empty"
import { PROVIDERS } from "../../kit/providers"
import { providerLabel } from "./kit/audit-labels"

const BRANDS = {
	maple: { icon: "MapleMark", accent: "var(--color-brand-maple)" },
	vercel: PROVIDERS.vercel,
	gcp: PROVIDERS.gcp,
	aws: PROVIDERS.aws,
	github: PROVIDERS.github,
	fleet: PROVIDERS.fleet,
} satisfies Record<AuditTrailProvider, IntegrationBrand>

/** A platform a newer writer added gets a neutral history mark. */
const UNKNOWN_BRAND: IntegrationBrand = {
	icon: "HistoryIcon",
	accent: "var(--primary)",
	iconClassName: "text-muted-foreground",
}

const isProvider = Schema.is(AuditTrailProvider)

export const providerBrand = (provider: string): IntegrationBrand =>
	isProvider(provider) ? BRANDS[provider] : UNKNOWN_BRAND

/** The platform's bare mark, tinted like its plate. */
export const ProviderMark = <M>(h: Html.H<M>, provider: string, size = 14) => {
	const brand = providerBrand(provider)
	return HStack(h, {
		as: "span",
		inline: true,
		align: "stretch",
		className: cn("shrink-0", brand.iconClassName),
	})
		.attrs({
			"aria-hidden": "true",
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
