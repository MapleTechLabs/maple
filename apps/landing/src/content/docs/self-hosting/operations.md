---
title: "Operate self-hosted Maple: backups"
description: "Back up the /data volume, upgrade container images, recover from unclean shutdowns, rotate ingest and access secrets, and manage telemetry."
group: "Self-hosting"
order: 4
navLabel: "Operations"
---

Day-two operations for a [self-hosted Maple](/docs/self-hosting) container: backing up the `/data` volume, upgrading images, recovering from unclean shutdowns, and rotating secrets.

## Data and backups

Everything lives on the `/data` volume: the store, its [restore points](/docs/local-mode/checkpoints-and-archives) and the CLI's config. Back up the volume to back up Maple.

- Give the container time to stop cleanly: `--stop-timeout 30`, or `stop_grace_period` in Compose.
- The server runs as an unprivileged user (uid 10001). A volume mounted as root is handed to that user on start.
- Run commands that change the store as the server's user: `docker exec -u 10001 maple maple checkpoint` (with Compose, `docker compose exec -u 10001 maple maple checkpoint`). Read-only commands such as `maple services` can run as any user.

## Upgrades

Pull the new image and recreate the container on the same volume. `latest` follows each stable release. To choose when you upgrade, pin a [release](https://github.com/MapleTechLabs/maple/releases) tag: `ghcr.io/mapletechlabs/maple:vX.Y.Z` (the `v` is part of the tag).

Some releases change how the store is laid out. The new image then stops at startup, leaves your data as it was, and asks for a migration. Stop the container, migrate the volume once, and start it again:

```bash
docker stop maple
docker run --rm -v maple-data:/data \
  ghcr.io/mapletechlabs/maple:latest schema migrate --yes
docker start maple
```

With Docker Compose:

```bash
docker compose down
docker compose run --rm maple schema migrate --yes
docker compose up -d
```

The migration copies the store, so the volume needs free space for a second copy. The original stays on the volume as a rollback point until you remove it with [`maple schema gc`](/docs/reference/cli#maple-schema). Restore points taken before the migration cannot be restored by the new version.

## If the container is killed

When the container is killed before it can stop cleanly (out of memory, a host crash), it starts again from its last restore point. It moves the damaged store aside as `/data/.maple/data.quarantine-*`, which you can delete once Maple is running again.

Restore points are taken on each start of a store that has data, and every 30 minutes while new data arrives. A kill loses the data that arrived after the last finished restore point was started: up to 30 minutes plus the time it takes to create two (the last finished one and the one in progress), or more if creating them fails. A store killed before its first restore point starts empty, since there is nothing to restore.

One case needs you: a container killed and then upgraded to an image with a different storage engine cannot read the old restore point, and stops with an explanation. Run the previous image once to recover, or start fresh with:

```bash
docker run --rm -v maple-data:/data \
  ghcr.io/mapletechlabs/maple:latest reset --yes
```

With Docker Compose, which names the volume after the project, run this from the directory with `compose.yaml`:

```bash
docker compose down
docker compose run --rm maple reset --yes
docker compose up -d
```

## Rotating secrets

Change the variable and recreate the container. A new access token signs every browser out and needs updating in scripts and CLI setups. A new ingest key needs updating in every exporter.

## What connects to the internet

The server sends its own traces and metrics (service `maple-cli`) to Maple by default, as described in [What connects to the internet](/docs/local-mode#what-connects-to-the-internet). Set `MAPLE_TELEMETRY=off` to turn that off. Your telemetry never leaves the server. The image does not check for updates.
