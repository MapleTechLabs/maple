import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogPortal,
	DialogPanel,
	DialogHeader,
	DialogTitle,
	DialogDescription,
	DialogFooter,
} from "@maple/views/kit/DialogView"
import { LinkButton } from "@maple/views/kit/Button"
import { buttonVariants } from "@maple/views/kit/button.styles"
import { choice, Msg, type Example } from "../model"

export const controls = { Kind: ["dialog", "alert-dialog", "sheet"] } as const

export const example: Example = (h, model) => {
	const kind = choice(model, controls, "Kind")
	const alert = kind === "alert-dialog"
	return Dialog(h, {
		props: { id: "details", kind, open: model.checked },
		onEmit: {
			RequestedOpen: () => Msg.SetChecked({ checked: true }),
			RequestedClose: () => Msg.SetChecked({ checked: false }),
		},
		view: (dialog) =>
			h.div.children(
				dialog
					.trigger(h.button)
					.class(buttonVariants())
					.children(alert ? "Review warning" : "View trace details"),
				DialogPortal(h, dialog)?.children(
					DialogHeader(h, kind).children(
						DialogTitle(h, kind, "details").children(
							alert ? "Trace unavailable" : "POST /checkout",
						),
						DialogDescription(h, kind, "details").children(
							alert
								? "This trace is outside the retention window. Choose a more recent trace."
								: "8 spans · 4 services · 203 ms",
						),
					),
					kind === "sheet" &&
						DialogPanel(h, kind, "details").children(
							h.dl.class("grid gap-3 text-ui").children(
								[
									["Service", "api-gateway"],
									["Operation", "POST /checkout"],
									["Duration", "203 ms"],
								].map(([label, value]) =>
									h.div
										.class("flex flex-wrap justify-between gap-2 border-b pb-3")
										.children(
											h.dt.class("text-muted-foreground").children(label),
											h.dd.class("font-mono tabular-nums").children(value),
										),
								),
							),
							LinkButton(
								h,
								{
									href: "/design-system/components/trace-waterfall/",
									variant: "outline",
									size: "sm",
									className: "mt-4",
								},
								["View waterfall"],
							),
						),
					alert &&
						DialogFooter(h, kind).children(
							dialog.close(h.button).class(buttonVariants()).children("Got it"),
						),
				) ?? [],
			),
	})
}
