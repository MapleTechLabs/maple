import { Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { MeasureSidebarOverflow } from "./frame-mounts"
import { ShellFrame } from "./Frame"

const Message = UiSchema.TaggedEnum({ Turned: {} })

/** Starts with the page's elements and ends with them. */
const PageLives = Mount.make("PageLives", {}, () => Effect.as(Effect.never, Component.noop))

const Host = Html.component({
	name: "FrameHost",
	props: Schema.Struct({}),
	model: Schema.Struct({ isMobile: Schema.Boolean }),
	message: Message,
}).make({
	init: () => ({ isMobile: true }),
	update: ($) => $.set({ isMobile: !$.model.isMobile }),
	view: (h, model) =>
		ShellFrame(h, {
			isMobile: model.isMobile,
			isSidebarOpen: true,
			isMobileNavOpen: false,
			sidebar: () => ({ header: h.div, nav: [], footer: h.div }),
			topbar: h.div,
			banners: [],
			page: h.main
				.onMount(PageLives())
				.children(h.button.on("click", Message.Turned()).children("Turn")),
			isAppOutdated: false,
			onReload: Message.Turned(),
			supportChannel: null,
		}),
})

it("keeps the page's elements when a phone turns and the open sidebar comes and goes", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, {})
					// Acknowledged once: a page built again would start it again.
					s.expectMount(PageLives())
					const turn = HtmlLocator.role("button", { name: "Turn" })
					s.click(turn).expectMount(MeasureSidebarOverflow())
					s.click(turn)
					s.expect(turn).toExist()
				}),
			),
		),
	).resolves.toBeUndefined())
