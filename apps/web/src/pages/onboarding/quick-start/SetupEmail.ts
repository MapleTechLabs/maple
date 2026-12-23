/** "Email me the setup": the agent prompt and this page's link, for the computer the code is on. */
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { QuickStartMessage, type SetupEmailSurface } from "./messages"
import type { SetupEmail } from "./model"

type H = Html.H<QuickStartMessage>

/** A bordered line of a step: a sentence, then its actions. */
export const NoteRow = (h: H) =>
	HStack(h, {
		gap: "3",
		justify: "between",
		wrap: true,
		className: "rounded-md border border-border px-4 py-3",
	})

/** The line's sentence: `idle` until the email went out or failed. */
export const SetupEmailText = (h: H, email: SetupEmail, idle: string) =>
	Typography(h, {
		size: "xs",
		tone: email._tag === "Failed" ? "error" : "muted",
		as: "p",
		className: "min-w-48 flex-1",
	})
		.attr("aria-live", "polite")
		.children(
			email._tag === "Failed"
				? email.message
				: email._tag === "Sent"
					? "Sent. Open it on the computer your code is on."
					: idle,
		)

export const SetupEmailButton = (h: H, email: SetupEmail, surface: SetupEmailSurface) =>
	email._tag === "Sent"
		? null
		: Button(h, { variant: "outline", size: "sm", isLoading: email._tag === "Sending" }, [
				"Email me the setup",
			]).on("click", QuickStartMessage.ClickedEmailSetup({ surface }))

export const SetupLinkButton = (h: H, setupLink: string) =>
	CopyButton(h, {
		key: "setup-link",
		props: {
			value: setupLink,
			label: "link to this setup",
			idleLabel: "Copy link",
			idleIcon: "LinkIcon",
			variant: "ghost",
			size: "sm",
		},
		onEmit: (event) => (event._tag === "Copied" ? QuickStartMessage.CopiedSetupLink() : undefined),
	})
