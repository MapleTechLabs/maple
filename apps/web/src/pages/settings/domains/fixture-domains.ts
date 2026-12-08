/** The Domains tab's fixture rows: verified with each enrollment mode, and one still unverified. */
export const fixtureDomains = () =>
	[
		{
			id: "dom_acme",
			name: "acme.com",
			isVerified: true,
			enrollment: "automatic_invitation",
			affiliationEmail: "ada@acme.com",
		},
		{
			id: "dom_acme_eu",
			name: "acme.eu",
			isVerified: true,
			enrollment: "automatic_suggestion",
			affiliationEmail: "ops@acme.eu",
		},
		{
			id: "dom_acme_io",
			name: "acme.io",
			isVerified: true,
			enrollment: "manual_invitation",
			affiliationEmail: "ada@acme.io",
		},
		{
			id: "dom_staging",
			name: "staging.acme.dev",
			isVerified: false,
			enrollment: "manual_invitation",
			affiliationEmail: null,
		},
	] as const
