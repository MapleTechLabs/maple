---
title: "Self-host Maple on Render"
description: "Deploy self-hosted Maple to Render in one click using the maple-render blueprint, preconfigured with a 10 GB disk, 2 GB RAM, and TLS."
group: "Platforms"
order: 1
icon: "render"
navLabel: "Render"
---

Deploy [self-hosted Maple](/docs/self-hosting) to Render in one click using the [maple-render](https://github.com/MapleTechLabs/maple-render) blueprint—preconfigured with a 10 GB persistent disk at `/data`, 2 GB RAM, `/health` checks, and managed TLS.

<a class="deploy-button" href="https://render.com/deploy?repo=https://github.com/MapleTechLabs/maple-render">
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.263.007c-3.121-.147-5.744 2.109-6.192 5.082-.018.138-.045.272-.067.405-.696 3.703-3.936 6.507-7.827 6.507-1.388 0-2.691-.356-3.825-.979a.2024.2024 0 0 0-.302.178V24H12v-8.999c0-1.656 1.338-3 2.987-3h2.988c3.382 0 6.103-2.817 5.97-6.244-.12-3.084-2.61-5.603-5.682-5.75" /></svg>
  <span>Deploy to Render</span>
  <svg class="deploy-button__arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8" /></svg>
</a>

The button deploys the [maple-render](https://github.com/MapleTechLabs/maple-render) blueprint, so the service starts out configured:

<dl class="spec-list">
  <div><dt>Instance</dt><dd>1<span>the store is a local database</span></dd></div>
  <div><dt>Disk</dt><dd>10 GB at <code>/data</code></dd></div>
  <div><dt>Plan</dt><dd><code>1c-2g</code><span>512 MB plans can run out of memory</span></dd></div>
  <div><dt>Health check</dt><dd><code>/health</code></dd></div>
  <div><dt>TLS</dt><dd>Handled by Render<span>no proxy to run</span></dd></div>
</dl>

## Set it up

First, generate an ingest key:

```bash
openssl rand -hex 32
```

- **Ingest key:** paste it into `MAPLE_LOCAL_INGEST_KEY` on the deploy page.
- **Access token:** Render generates it. Copy `MAPLE_LOCAL_ACCESS_TOKEN` from the service's **Environment** tab once the deploy finishes.
- **Sign in:** open the service's `onrender.com` URL and paste the token.

## Upgrades, scaling, and maintenance

- **Single replica only:** Keep the service at one instance—the embedded store lives on the attached `/data` disk and cannot be shared across replicas.
- **Disk & memory:** The blueprint provisions `1c-2g` (2 GB RAM) and a 10 GB disk. Resize the disk in Render's **Disks** tab if your raw telemetry outgrows 10 GB; avoid downgrading below 2 GB RAM.
- **Upgrading:** Trigger a manual deploy from Render to pull the latest image, or pin a specific [release](https://github.com/MapleTechLabs/maple/releases) tag (`ghcr.io/mapletechlabs/maple:vX.Y.Z`) in the service settings. If the new version asks for a store migration, see [Upgrades](/docs/self-hosting/operations#upgrades).
- **Rotating secrets:** Update `MAPLE_LOCAL_INGEST_KEY` or `MAPLE_LOCAL_ACCESS_TOKEN` under **Environment** and redeploy. Rotating the access token signs out existing browser sessions.

## Next steps

- [Connect apps & CLI](/docs/self-hosting/connect): send OTLP telemetry and connect the `maple` CLI to your Render URL.
- [Operate self-hosted Maple](/docs/self-hosting/operations): backups, crash recovery, and secret rotation.
