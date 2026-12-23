# Vendored skill

Source: https://github.com/cloudflare/security-audit-skill (`skills/security-audit` and `LICENSE`, MIT)
Commit: ff8913ca900023b4b50b7d0db54fb9c321d7d29f

Every file here is upstream and unmodified, except this file and the two `validate-*.d.cts`
declarations, which are Maple's. To update: copy the new upstream files over these, set the
commit above, and run `bun run --cwd packages/security-audit vendor` to regenerate
`src/skill-files.generated.ts`. `bun run test` fails while the generated module is stale and runs
the upstream validator tests unchanged.
