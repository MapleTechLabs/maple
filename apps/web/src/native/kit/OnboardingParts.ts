// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { BRAND, brandMark } from "../../platform/brand"

// The full-screen onboarding screens' shared chrome (Effect UI): `/org-required` and `/quick-start`
// draw the same brand, header band, lede and dithered backdrop.

/** The brand's mark and wordmark at the top left of an onboarding screen; `isTinted: false` inherits the ink. */
export const OnboardingBrand = <M>(h: Html.H<M>, isTinted = true) =>
	HStack(h, isTinted ? { gap: "2", align: "center", className: "text-foreground" } : { gap: "2" }).children(
		Icon(h, brandMark().icon, { size: 20, className: brandMark().textClass }).attr("aria-hidden", "true"),
		h.span.class("font-display text-lg font-semibold tracking-tight").children(BRAND.wordmark),
	)

/** The fixed header band's padding, above an onboarding screen's scrolling column. */
export const HEADER_BAND_CLASS = "shrink-0 px-6 py-5 sm:px-12 lg:px-16"

/** The fixed header band above an onboarding screen's scrolling column. */
export const OnboardingHeaderBand = <M>(h: Html.H<M>) => h.div.class(HEADER_BAND_CLASS)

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

/** The lede under a quick-start step's display heading, across the column. */
export const StepLede = <M>(h: Html.H<M>) => h.p.class("text-title leading-relaxed text-muted-foreground")

/** A quick-start step footer's margins, lined up with the padded column above it. */
export const STEP_FOOTER_LAYOUT = "mx-6 mb-4 sm:mx-12 lg:mx-16"

/** A muted hint beside a step footer's buttons, hidden on phones. */
export const StepFooterHint = <M>(h: Html.H<M>) =>
	h.span.class("hidden text-sm text-muted-foreground sm:inline")

/** A preview card's headline ("3 places light up"). */
export const PreviewHeadline = <M>(h: Html.H<M>) => h.span.class("font-display text-xl font-semibold")

/** A start card's title on the live screen. */
export const StartCardTitle = <M>(h: Html.H<M>) => h.span.class("text-title font-medium")

/** Small text in the good tone ("Connected", "Data is flowing"). */
export const GOOD_TEXT_CLASS = "text-sm text-severity-info"

/** A preview row's status: the good tone once it holds, muted while waiting. */
export const statusTextClass = (isGood: boolean) =>
	isGood ? "text-xs text-severity-info" : "text-xs text-muted-foreground"

/** A setup prompt shown as text to copy by hand. */
export const PROMPT_TEXT_CLASS = "font-mono text-xs"
