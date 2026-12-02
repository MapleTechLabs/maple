// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The region step, first for an org created without a region. This region continues here; the other
 * moves onboarding there. As `page/onboarding/quick-start-region-view`.
 */
import type { Html } from "@effect/ui/html"
import { MapleRegion } from "@maple/domain/organization-regions"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { REGION_CARDS } from "../../../../page/onboarding/quick-start-region-view"
import { OnboardingLede } from "../../../kit/OnboardingParts"
import { OptionCard } from "../../../kit/OptionCard"
import { RegionFlag } from "../../../kit/RegionFlag"
import { QuickStartMessage, type RegionChoice } from "./messages"

type H = Html.H<QuickStartMessage>

/** The residency line, its dot in the region's map colour. */
const Residency = (h: H, region: MapleRegion) =>
	HStack(h, {
		gap: "1.5",
		align: "center",
		inline: true,
		as: "span",
		className: typographyClass({ size: "xs", tone: "muted" }),
	}).children(
		StatusDot(h, { tone: "custom", className: REGION_CARDS[region].dot }),
		REGION_CARDS[region].residency,
	)

const RegionCard = (h: H, choice: RegionChoice, region: MapleRegion) => {
	const isActive = choice.selected === region
	const card = REGION_CARDS[region]
	return OptionCard(h, {
		type: "radio",
		name: "onboarding-region",
		layout: "stacked",
		isChecked: isActive,
		isDisabled: choice.isSaving,
		onChange: QuickStartMessage.PickedRegion({ region }),
		label: card.name,
		title: card.name,
		description: card.place,
		media: RegionFlag(
			h,
			region,
			cn(
				"h-12 w-18 transition-[opacity,filter] duration-150 motion-reduce:transition-none",
				!isActive && "opacity-70 saturate-50 group-hover:opacity-100 group-hover:saturate-100",
			),
		),
		footer: Residency(h, region),
	})
}

export const RegionStep = (h: H, choice: RegionChoice) =>
	VStack(h, {
		align: "center",
		justify: "center",
		grow: true,
		className: "px-6 pb-12 pt-4 sm:px-12",
	}).children(
		VStack(h, { gap: "8", className: "w-full max-w-3xl" }).children(
			VStack(h, { gap: "2.5", align: "center", className: "text-center" }).children(
				Heading(h, { level: 1, variant: "display" }).children("Where should your data live?"),
				OnboardingLede(h).children(
					"Each region is a separate Maple. Your telemetry, dashboards and alerts are stored and processed only in the one you pick.",
				),
			),
			h.fieldset
				.class("grid min-w-0 gap-3 sm:grid-cols-2")
				.children(
					h.legend.class("sr-only").children("Data region"),
					...Arr.map(MapleRegion.literals, (region) => RegionCard(h, choice, region)),
				),
			h.p
				.attrs({
					"aria-live": "polite",
					"aria-atomic": "true",
					class: cn(
						"min-h-5 text-center text-xs leading-relaxed",
						choice.errorMessage !== null ? TONE_TEXT.crit : "text-muted-foreground",
					),
				})
				.children(choice.errorMessage ?? "An organization stays in the region it starts in."),
			HStack(h, { align: "stretch", justify: "center" }).children(
				Button(h, { size: "lg", className: "min-w-44", isLoading: choice.isSaving }, [
					"Continue",
					Icon(h, "ArrowRightIcon", { size: 16 }),
				]).on("click", QuickStartMessage.ClickedRegionContinue()),
			),
		),
	)
