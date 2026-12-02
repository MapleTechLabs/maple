// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { MAPLE_MARK_PATH } from "@maple/views/ui/icons.generated"
import { Array as Arr } from "effect"
import { BRAND, brandMark } from "../../platform/brand"

// `BootSplash` (Effect UI): `layout/boot-splash`, the splash shown while the session resolves and while
// an onboarding screen waits on what it needs (the plan, a page leaving for another region).

const TRACKS = [1, 2, 3, 4, 5]

const Lid = <M>(h: Html.H<M>, x: string, y: string) =>
	h.rect.attrs({
		class: "boot-lid",
		x,
		y,
		width: "142",
		height: "222",
		fill: "currentColor",
	})

/** The boot splash: Safesight's is still, Maple's tree blinks over its trace. */
export const BootSplash = <M>(h: Html.H<M>) => (BRAND.id === "maple" ? MapleSplash(h) : StillSplash(h))

/** Matches the static splash `vite-plugin-brand.ts` writes into index.html. */
const StillSplash = <M>(h: Html.H<M>) =>
	h.main
		.attrs({
			role: "status",
			"aria-label": `Loading ${BRAND.name}`,
			class: "flex min-h-screen w-full flex-col items-center justify-center gap-5 bg-background",
		})
		.children(
			h.svg
				.attrs({
					viewBox: "0 0 739 739",
					width: "56",
					height: "56",
					"aria-hidden": "true",
					class: brandMark().textClass,
				})
				.children(
					h.path.attrs({ "fill-rule": "evenodd", fill: "currentColor", d: brandMark().path }),
				),
			h.p.class("boot-caption").children(BRAND.loadingCaption),
			h.span.class("sr-only").children("Loading…"),
		)

const MapleSplash = <M>(h: Html.H<M>) =>
	h.main
		.attrs({
			role: "status",
			"aria-label": "Loading Maple",
			class: "flex min-h-screen w-full flex-col items-center justify-center gap-6 bg-background",
		})
		.children(
			h.div.class("boot-mark").children(
				h.svg
					.attrs({ viewBox: "0 0 739 739", width: "56", height: "56", "aria-hidden": "true" })
					.children(
						h.path.attrs({
							"fill-rule": "evenodd",
							fill: "currentColor",
							d: MAPLE_MARK_PATH,
						}),
						Lid(h, "119", "255"),
						Lid(h, "284", "275"),
					),
			),
			h.div
				.attrs({ class: "boot-trace", "aria-hidden": "true" })
				.children(
					...Arr.map(TRACKS, (index) => h.span.class(`boot-track boot-track--${index}`)),
					...Arr.map(TRACKS, (index) => h.span.class(`boot-span boot-span--${index}`)),
					h.span.class("boot-scan"),
				),
			h.p.class("boot-caption").children("Collecting spans…"),
			h.span.class("sr-only").children("Loading…"),
		)
