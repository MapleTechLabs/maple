/** Runtime renderer for onboarding's "Email me the setup": the coding-agent prompt and the way back. */
import { escapeHtml } from "@maple/strings"
import { brandValues, type EmailBrand } from "./brand"
import { PAGE } from "./generated/setup-guide"
import { fill, preheaderPadding, truncate } from "./template"

export interface SetupGuideProps {
	orgName: string
	/** The coding-agent prompt, line by line as the dashboard shows it. */
	prompt: string
	/** The setup page on the org's dashboard. */
	setupUrl: string
	/** The product the org uses; Maple when absent. */
	brand?: EmailBrand | undefined
}

export function renderSetupGuide(props: SetupGuideProps): string {
	const orgName = truncate(props.orgName, 60)
	const previewText = `One prompt for your coding agent, and the link to finish setting up ${orgName}.`
	return fill(
		PAGE,
		{
			previewText,
			orgName,
			prompt: props.prompt,
			setupUrl: props.setupUrl,
			...brandValues(props.brand),
		},
		{ preheaderPad: escapeHtml(preheaderPadding(previewText)) },
	)
}
