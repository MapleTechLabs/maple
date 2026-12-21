import { LinkButton } from "@maple/views/kit/Button"
import { AlertAction, Alert, AlertTitle, AlertDescription } from "@maple/views/kit/Alert"
import { Icon } from "@maple/views/kit/Icon"
import { choice, type Example } from "../model"

const alerts = [
	["default", "CircleInfoIcon", "Trace retention", "Traces are kept for seven days."],
	["done", "CircleCheckIcon", "Export complete", "Your report is ready to download."],
	["info", "CircleInfoIcon", "Waiting for traces", "Send a request to see its first trace."],
	["ok", "CircleCheckIcon", "Service connected", "Maple received the first span from checkout-api."],
	[
		"warn",
		"AlertWarningIcon",
		"Latency above threshold",
		"The 95th percentile exceeded 500 ms for five minutes.",
	],
	["crit", "CircleXmarkIcon", "Export failed", "Check the endpoint and API key before retrying."],
] as const

export const controls = { Size: ["default", "sm"], Content: ["full", "title only", "with actions"] } as const

export const example: Example = (h, model) =>
	h.div.class("grid gap-4 w-full max-w-xl").children(
		alerts.map(([variant, icon, title, description]) =>
			h.div.class("grid gap-1.5 sm:grid-cols-[4rem_1fr] sm:items-center").children(
				h.code.class("text-xs text-muted-foreground").children(variant),
				Alert(h, { variant, size: choice(model, controls, "Size"), role: null }).children(
					Icon(h, icon),
					AlertTitle(h).children(title),
					choice(model, controls, "Content") !== "title only" &&
						AlertDescription(h, "text-pretty").children(description),
					choice(model, controls, "Content") === "with actions" &&
						variant === "warn" &&
						AlertAction(h).children(
							LinkButton(
								h,
								{
									href: "/design-system/components/chart/",
									size: "xs",
									variant: "outline",
								},
								["View chart"],
							),
						),
					choice(model, controls, "Content") === "with actions" &&
						variant === "info" &&
						AlertAction(h).children(
							LinkButton(
								h,
								{
									href: "/docs/getting-started/quickstart/",
									size: "xs",
									variant: "outline",
								},
								["Quickstart"],
							),
						),
				),
			),
		),
	)
