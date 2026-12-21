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
import { TRACE_ID, SERVICES, TOTAL_DURATION_MS, WATERFALL_ROWS } from "../../trace-explorer/fixture"
import { choice, Msg, type Example } from "../model"

export const controls = { Kind: ["dialog", "alert-dialog", "sheet"], Footer: ["separated", "bare"] } as const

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
								: `${WATERFALL_ROWS.length} spans · ${SERVICES.length} services · ${TOTAL_DURATION_MS} ms`,
						),
					),
					!alert &&
						DialogPanel(h, kind, "details").children(
							h.dl.class("grid gap-3 text-ui").children(
								[
									["Service", "api-gateway"],
									["HTTP status", "200 OK"],
									["Trace ID", TRACE_ID],
								].map(([label, value]) =>
									h.div
										.class(
											"flex flex-wrap justify-between gap-2 border-b pb-3 last:border-0 last:pb-0",
										)
										.children(
											h.dt.class("text-muted-foreground").children(label),
											h.dd.class("font-mono tabular-nums").children(value),
										),
								),
							),
						),
					DialogFooter(
						h,
						kind,
						choice(model, controls, "Footer") === "bare"
							? "border-0 bg-transparent pt-0"
							: undefined,
					).children(
						dialog
							.close(h.button)
							.class(buttonVariants({ variant: alert ? "default" : "outline", size: "sm" }))
							.children(alert ? "Got it" : "Close"),
						!alert &&
							LinkButton(
								h,
								{ href: "/design-system/components/trace-waterfall/", size: "sm" },
								["View waterfall"],
							),
					),
				) ?? [],
			),
	})
}
