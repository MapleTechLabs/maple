// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Heading } from "@maple/views/kit/Heading"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr } from "effect"

// `AuthLayout` (Effect UI): `page/onboarding/auth-layout`'s centred brand card for the signed-out
// and interstitial screens (CLI login, MCP consent, unsubscribe, org required).

const GRID_STYLE = styleText({
	"background-image": Arr.join(
		[
			"linear-gradient(to right, color-mix(in oklab, var(--foreground) 8%, transparent) 1px, transparent 1px)",
			"linear-gradient(to bottom, color-mix(in oklab, var(--foreground) 8%, transparent) 1px, transparent 1px)",
		],
		", ",
	),
	"background-size": "60px 60px",
	"mask-image": "radial-gradient(ellipse 70% 60% at 50% 40%, black, transparent)",
})

const GLOW_STYLE = styleText({
	width: "600px",
	height: "400px",
	top: "50%",
	left: "50%",
	transform: "translate(-50%, -50%)",
	background:
		"radial-gradient(ellipse at center, var(--color-primary-a2) 0%, var(--color-primary-a1) 40%, transparent 70%)",
})

/** The card on its grid and glow, `maxWidth` a Tailwind `max-w-*` class. */
export const AuthLayout = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	maxWidth: string,
	children: C,
) =>
	h.main
		.class(
			"relative flex min-h-dvh flex-col items-center justify-center overflow-hidden px-4 py-10 sm:p-6",
		)
		.children(
			h.div
				.class("pointer-events-none absolute inset-0 -z-10 hidden sm:block")
				.attr("style", GRID_STYLE),
			h.div.class("absolute -z-10 pointer-events-none").attr("style", GLOW_STYLE),
			h.p.class("mb-6 text-lg font-semibold tracking-tight text-foreground").children("maple"),
			h.div
				.class(`relative w-full ${maxWidth} sm:border sm:border-border sm:bg-card sm:p-6`)
				.children(children),
		)

export const AuthTitle = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	children: C,
	className?: string,
) => Heading(h, { level: 1, variant: "title", className }).children(children)

export const AuthDescription = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	children: C,
	className?: string,
) => h.p.class(cn("mt-2 text-sm text-muted-foreground", className)).children(children)

/** The card's centred status line while it loads or hands off (`role="status"`). */
export const AuthStatus = <M>(h: Html.H<M>, text: string) =>
	h.p.attrs({ role: "status", class: "py-8 text-center text-sm text-muted-foreground" }).children(text)

/** The sunken box that names who is asking (a device, an MCP client). */
export const AuthRequestBox = <M>(h: Html.H<M>) =>
	h.div.class("space-y-1 border border-border bg-surface-sunken p-3")

/** A bulleted list of what a grant allows. */
export const AuthGrantList = <M>(h: Html.H<M>) => h.ul.class("list-disc space-y-1 pl-5")

/** An outcome's detail line under its title. */
export const AuthOutcomeDetail = <M>(h: Html.H<M>) => h.p.class("mt-1 text-sm text-muted-foreground")
