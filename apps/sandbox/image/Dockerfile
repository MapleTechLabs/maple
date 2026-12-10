# The repository sandbox's container. Sandbox SDK 1.0 ships only its helper binary, so the
# toolset the agent tools promise (git, coreutils, awk, sed, jq, node, bun) is built here.
# `iproute2` brings up loopback inside the executor's per-run network namespace; `python3` runs the
# executor's artifact promotion helper; `pnpm` installs pnpm lockfiles during prepare.
# Every tag is pinned: `alchemy.run.ts` rebuilds on a content change, and `verify:image` runs this.
FROM docker.io/cloudflare/sandbox:1.0.3 AS sandbox
FROM docker.io/oven/bun:1.4.5-slim AS bun

# The repository scanners: gitleaks (secrets in history) and Trivy (`trivy config`, infrastructure as
# code). Pinned by version and by each release archive's sha256. Trivy's misconfiguration checks are
# embedded in its binary, so the pinned archive is the checks bundle too; scans pass
# `--skip-check-update` and never download one.
FROM docker.io/library/node:24-trixie-slim AS scanners
ARG TARGETARCH
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256_AMD64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG GITLEAKS_SHA256_ARM64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
ARG TRIVY_VERSION=0.76.2
ARG TRIVY_SHA256_AMD64=bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf
ARG TRIVY_SHA256_ARM64=ab9d51f86e6a5fb936f605faff6b593ac51bc378fff4d3e8b9d58358b9c367c3
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& rm -rf /var/lib/apt/lists/*
RUN set -eu; \
	case "${TARGETARCH:-amd64}" in \
		amd64) gl_arch=x64; gl_sha="$GITLEAKS_SHA256_AMD64"; tv_arch=64bit; tv_sha="$TRIVY_SHA256_AMD64" ;; \
		arm64) gl_arch=arm64; gl_sha="$GITLEAKS_SHA256_ARM64"; tv_arch=ARM64; tv_sha="$TRIVY_SHA256_ARM64" ;; \
		*) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
	esac; \
	curl -fsSL -o /tmp/gitleaks.tgz "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${gl_arch}.tar.gz"; \
	echo "${gl_sha}  /tmp/gitleaks.tgz" | sha256sum -c -; \
	curl -fsSL -o /tmp/trivy.tgz "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-${tv_arch}.tar.gz"; \
	echo "${tv_sha}  /tmp/trivy.tgz" | sha256sum -c -; \
	mkdir -p /out; \
	tar -xzf /tmp/gitleaks.tgz -C /out gitleaks; \
	tar -xzf /tmp/trivy.tgz -C /out trivy; \
	chmod 0755 /out/gitleaks /out/trivy

FROM docker.io/library/node:24-trixie-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates git iproute2 jq python3 \
	&& rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.34.9 && npm cache clean --force
# Executor checkouts are root-owned and read by each agent's own uid.
RUN git config --system safe.directory '*'
COPY promote.py /usr/local/lib/maple/promote.py
# `Files` and `DirectoryBackup` run this helper; its tag must match `@cloudflare/sandbox`.
COPY --from=sandbox /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=scanners /out/gitleaks /out/trivy /usr/local/bin/
# The scanners' own config (`packages/domain/src/repo-scan-reports.ts` passes these paths), so a
# scanned repository's .gitleaks.toml, .gitleaksignore, trivy.yaml and .trivyignore are never read.
RUN mkdir -p /usr/local/share/maple/scan/no-ignore \
	&& printf '[extend]\nuseDefault = true\n' > /usr/local/share/maple/scan/gitleaks.toml \
	&& printf 'severity: [UNKNOWN, LOW, MEDIUM, HIGH, CRITICAL]\n' > /usr/local/share/maple/scan/trivy.yaml
# A restore needs the target's parent to exist, and the seed lands under it.
RUN mkdir -p /workspace
# The Durable Object runs everything through `exec()`; the container only has to stay up.
CMD ["sleep", "infinity"]
