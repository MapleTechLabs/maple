// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"

// The full-screen onboarding screens' shared chrome (Effect UI): `/org-required` and `/quick-start`
// draw the same brand, header band, lede and dithered backdrop.

/** The Maple mark and wordmark at the top left of an onboarding screen. */
export const OnboardingBrand = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "2", align: "center", className: "text-foreground" }).children(
		Icon(h, "MapleMark", { size: 20, className: "text-brand-maple" }).attr("aria-hidden", "true"),
		h.span.class("font-display text-lg font-semibold tracking-tight").children("maple"),
	)

/** The fixed header band above an onboarding screen's scrolling column. */
export const OnboardingHeaderBand = <M>(h: Html.H<M>) => h.div.class("shrink-0 px-6 py-5 sm:px-12 lg:px-16")

/** The title-size muted lede under an onboarding screen's display heading. */
export const OnboardingLede = <M>(h: Html.H<M>) =>
	h.p.class("max-w-md text-title leading-relaxed text-muted-foreground")

/** A medium label at the dashboard's UI size, inside an onboarding preview. */
export const PreviewLabel = <M>(h: Html.H<M>, className?: string) =>
	h.span.class(cn(className, "text-ui font-medium"))

/** The dithered backdrop canvas, filling its layer; `reach` is how far the field spreads. */
export const DitherBackdrop = <M>(h: Html.H<M>, reach: string, className?: string | false) =>
	h.canvas
		.attrs({ class: cn("absolute left-0 top-0 size-full", className), "data-reach": reach })
		.onMount(DrawDitherField())
