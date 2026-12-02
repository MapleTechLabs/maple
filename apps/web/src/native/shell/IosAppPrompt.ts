// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { IOS_APP_NAME, IOS_APP_STORE_URL } from "@maple/domain/mobile-app"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { QrCode } from "@maple/views/kit/QrCode"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// The sidebar's nudge to install the iPhone app (Effect UI), as `shell/ios-app-prompt`: a small card
// over the footer rows with a QR code (desktop only) beside Apple's badge. The parent decides who
// sees it (`iosPromptUser`) and saves the dismissal.

export interface IosAppPromptInputs<M> {
	/** The signed-in user it is for; `null` draws nothing (self-hosted, before Clerk, dismissed). */
	readonly userId: string | null
	readonly isMobile: boolean
	readonly onDismiss: (userId: string) => M
}

const STORE_LABEL = "Download on the App Store"

const StoreBadge = <M>(h: Html.H<M>) =>
	h.a
		.attrs({
			href: IOS_APP_STORE_URL,
			target: "_blank",
			rel: "noopener noreferrer",
			"aria-label": STORE_LABEL,
			class: "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring",
		})
		.children(
			h.img.attrs({
				src: "/app-store-badge.svg",
				alt: "",
				width: "120",
				height: "40",
				class: "block h-10 w-auto",
			}),
		)

/** The card, or nothing; the collapsed rail and a short window have no room for it. */
export const IosAppPrompt = <M>(h: Html.H<M>, inputs: IosAppPromptInputs<M>) => {
	const userId = inputs.userId
	if (userId === null) return []
	return [
		VStack(h, {
			as: "section",
			gap: "2",
			// The Search row's surface. The footer does not scroll, so a short window drops the card.
			className:
				"mt-2 rounded-lg border border-sidebar-border bg-background p-3 group-data-[collapsible=icon]:hidden [@media(max-height:700px)]:hidden",
		})
			.attrs({ "aria-label": IOS_APP_NAME })
			.children(
				HStack(h, { align: "start", justify: "between", gap: "2" }).children(
					Typography(h, { size: "ui", weight: "medium" }).children("Maple on your iPhone"),
					IconButton(h, { label: "Dismiss", size: "icon-2xs", className: "-mr-1 shrink-0" }, [
						Icon(h, "XmarkIcon", { size: 12 }),
					]).on("click", inputs.onDismiss(userId)),
				),
				HStack(h, { gap: "3", align: "stretch" }).children(
					// A phone opens the listing from the badge; a code to scan is for the desktop.
					!inputs.isMobile &&
						h.div.class("shrink-0 rounded-md border border-sidebar-border p-1").children(
							QrCode(h, {
								value: IOS_APP_STORE_URL,
								label: `QR code to ${IOS_APP_NAME} on the App Store`,
								className: "block size-16",
							}),
						),
					VStack(h, { justify: "between", gap: "1.5", className: "min-w-0" }).children(
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							"Critical alerts on your Lock Screen.",
						),
						StoreBadge(h),
					),
				),
			),
	]
}
