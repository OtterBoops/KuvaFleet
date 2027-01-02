# KuvaFleet

[![Build and Push Docker Image](https://github.com/OtterBoops/KuvaFleet/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/OtterBoops/KuvaFleet/actions/workflows/docker-publish.yml)
[![Release](https://img.shields.io/github/v/release/OtterBoops/KuvaFleet)](https://github.com/OtterBoops/KuvaFleet/releases/latest)
[![GHCR](https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-blue)](https://github.com/OtterBoops/KuvaFleet/pkgs/container/kuvafleet)
[![License](https://img.shields.io/badge/license-DBAD-lightgrey)](LICENSE)

Zero-touch Docker auto-discovery companion for [Kuvasz Uptime](https://kuvasz-uptime.dev).

Adding monitor entries to Kuvasz for every single service across dozens of compose files gets old fast. KuvaFleet takes the opposite approach: **mount the Docker socket and monitor everything by default.** It reads the Docker socket, discovers containers, and creates native Kuvasz Docker monitors through the v2 REST API, tagged with each container's Docker Compose project as its category.

---

## What it does

- **Zero-touch discovery:** Watches the Docker `/events` stream (`start`, `die`, `destroy`) for debounced instant syncs (reconnecting with backoff and triggering a reconcile sync on reconnect) and polls `/containers/json?all=1` on `SYNC_INTERVAL` as a safety net, creating native Kuvasz Docker monitors via `POST /api/v2/docker-monitors`.
- **Category grouping:** Sets each monitor's `category` from the `kuvafleet.group` label, falling back to the Compose project (`com.docker.compose.project`), then `DEFAULT_GROUP`.
- **Opt-out filtering:** Exclude temp or internal containers with wildcard environment variables or a single label.
- **Lightweight:** Single small container, zero runtime dependencies, uses Node's built-in `fetch`.

Each monitor is created with `name`, `dockerHost`, `container`, `category`, `uptimeCheckInterval` (minimum 5 seconds, default 60), `enabled: true`, `metricsHistoryEnabled`, `restartAlertEnabled`, optional `integrations`, `failureCountThreshold`, `timeoutMs`, and `metaValues: { managedBy: "kuvafleet" }`.

---

## Quick Start

Create a Kuvasz configuration file next to your compose file. Kuvasz reads it from `/config/kuvasz.yml` and needs a Docker host entry that matches `KUVASZ_DOCKER_HOST`:

```yaml
# kuvasz.yml
docker-hosts:
  - name: "local"
    url: "unix:///var/run/docker.sock"
```

Then add Kuvasz and KuvaFleet to the same compose file (see `compose.example.yaml` for a complete stack with PostgreSQL):

```yaml
services:
  kuvasz:
    image: kuvaszmonitoring/kuvasz:latest
    restart: unless-stopped
    ports:
      - "8080:8080"
    environment:
      ADMIN_USER: admin
      ADMIN_PASSWORD: "change-me-admin-password"
      ADMIN_API_KEY: "replace-with-a-random-api-key-at-least-16-chars"
      # Add DATABASE_HOST, DATABASE_USER and DATABASE_PASSWORD for your PostgreSQL instance.
      # Kuvasz requires PostgreSQL; see https://kuvasz-uptime.dev/setup/installation/
    volumes:
      - ./kuvasz.yml:/config/kuvasz.yml:ro
      - /var/run/docker.sock:/var/run/docker.sock:ro
    # Required if Kuvasz runs non-root: match your host's `getent group docker | cut -d: -f3`
    # group_add:
    #   - "988"

  kuvafleet:
    image: ghcr.io/otterboops/kuvafleet:latest
    restart: unless-stopped
    depends_on:
      - kuvasz
    environment:
      - KUVASZ_URL=http://kuvasz:8080
      - KUVASZ_API_KEY=replace-with-a-random-api-key-at-least-16-chars
      - KUVASZ_DOCKER_HOST=local
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
```

KuvaFleet needs to read the Docker socket itself to discover containers, while Kuvasz talks to the daemon through its own configured Docker host. Both need the socket mounted when monitoring containers on the same machine. The Kuvasz API key must match `ADMIN_API_KEY` in Kuvasz's environment (or `admin-auth.api-key` in `kuvasz.yml`) and be at least 16 characters long. If you run Kuvasz LAN-only with `ENABLE_AUTH=false`, Kuvasz ignores the `X-API-KEY` header, so any non-empty placeholder value for `KUVASZ_API_KEY` works.

`KUVASZ_DOCKER_HOST` must name a host defined in Kuvasz's `docker-hosts` section. If the host does not exist in Kuvasz, KuvaFleet exits at startup.

> **Note on YAML-managed monitors:** If you configure monitors in Kuvasz's YAML file, the REST API is read-only and returns HTTP 405. Monitor creation and deletion only works when monitors are managed through the database, UI, or API.

---

## Configuration

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `KUVASZ_URL` | `http://kuvasz:8080` | `http://` or `https://` URL of the Kuvasz instance (validated at startup) |
| `KUVASZ_API_KEY` | *(required)* | Kuvasz API key, sent as the `X-API-KEY` header. Set as `ADMIN_API_KEY` in Kuvasz, at least 16 characters |
| `KUVASZ_DOCKER_HOST` | `local` | Name of the Docker host configured in Kuvasz's `docker-hosts` YAML section. Must exist in Kuvasz or KuvaFleet exits at startup |
| `DOCKER_HOST` | *(unset)* | Docker daemon endpoint (`unix:///var/run/docker.sock`, `tcp://host:port`, `http://host:port`, or a socket path; validated at startup). Takes precedence over `DOCKER_SOCKET` |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker socket path or endpoint URL (`unix://`, `tcp://`, `http://`; validated at startup) KuvaFleet reads to discover containers when `DOCKER_HOST` is unset |
| `SYNC_INTERVAL` | `30` | Periodic reconcile safety-net frequency in seconds (minimum 5) |
| `EVENTS_ENABLED` | `true` | Watch Docker `/events` (`start`, `die`, `destroy`) for debounced instant syncs, with reconnect backoff and a reconcile sync on reconnect |
| `EVENT_DEBOUNCE_MS` | `2000` | Trailing debounce window in milliseconds for Docker event bursts (clamped to 100..60000) |
| `AUTO_DEREGISTER` | `true` | Delete stale or duplicate KuvaFleet-managed monitors when containers are destroyed, ignored, or already monitored |
| `DEFAULT_GROUP` | `Standalone` | Category for containers without a compose project or `kuvafleet.group` label |
| `DEFAULT_INTERVAL` | `60` | Default monitor check interval in seconds for containers without `kuvafleet.interval` (clamped to 5..2147483) |
| `DEFAULT_INTEGRATIONS` | *(unset)* | Comma-separated Kuvasz integration IDs to attach by default (e.g. `slack:ops,discord:alerts`; unset or empty leaves Kuvasz's default/existing integrations untouched) |
| `FAILURE_COUNT_THRESHOLD` | *(unset)* | Default consecutive failed checks before alerting (positive integer; unset uses Kuvasz's default) |
| `TIMEOUT_MS` | *(unset)* | Default Docker check timeout in milliseconds (positive integer; unset uses Kuvasz's default) |
| `IGNORE_CONTAINERS` | `kuvasz,kuvasz-db,kuvafleet` | Comma-separated names or wildcards (`*-dev,builder-*`). Unset keeps the default; an empty value ignores nothing |
| `IGNORE_GROUPS` | *(empty)* | Comma-separated group/Compose project names or wildcards (`dev-*,staging`) matched against resolved `groupName` or `com.docker.compose.project`; set `kuvafleet.ignore: "false"` on a container to monitor it anyway |
| `SKIP_BUILDX` | `true` | Ignore Docker Buildx / BuildKit builders |
| `SKIP_SABLIER` | `true` | Ignore Sablier on-demand sleeping containers (`sablier.enable: "true"`); set `kuvafleet.ignore: "false"` on a container to monitor it anyway |
| `SKIP_EXITED_CLEAN` | `true` | Skip unmonitored containers in `exited` state with exit code `0` (such as one-shot init/migration containers); already-monitored containers remain monitored and `kuvafleet.ignore: "false"` opts a container in |
| `METRICS_HISTORY_ENABLED` | `false` | Default Kuvasz monitor `metricsHistoryEnabled` (CPU and memory sampling); overridable per container with `kuvafleet.metrics` |
| `RESTART_ALERT_ENABLED` | `true` | Default Kuvasz monitor `restartAlertEnabled`; overridable per container with `kuvafleet.restart-alert` |

Boolean variables (`AUTO_DEREGISTER`, `SKIP_BUILDX`, `SKIP_SABLIER`, `SKIP_EXITED_CLEAN`, `METRICS_HISTORY_ENABLED`, `RESTART_ALERT_ENABLED`, `EVENTS_ENABLED`) accept `true`, `1`, `yes`, `on` and `false`, `0`, `no`, `off`, case-insensitively. Blank values silently use the default; any other non-empty value logs a warning and falls back to the default. `SYNC_INTERVAL` must be a positive whole number of seconds: `0` and values that are not entirely digits (for example `2m` or `10min`) log a warning and fall back to `30`, values from 1 to 4 are raised to 5, and values above 2147483 are lowered to 2147483. `DEFAULT_INTERVAL` follows the same rule with a default of `60`. `EVENT_DEBOUNCE_MS` must be a positive whole number of milliseconds: `0` and invalid values log a warning and fall back to `2000`, values from 1 to 99 are raised to 100, and values above 60000 are lowered to 60000. The `kuvafleet.interval` label takes a positive whole number of seconds, clamps values 1 to 4 up to 5, caps values at 2147483, and is ignored when it is `0` or not entirely digits. `FAILURE_COUNT_THRESHOLD` and `TIMEOUT_MS` must be positive whole numbers: `0` and values that are not entirely digits log a warning and leave Kuvasz's default in place, and values above 2147483647 are capped at 2147483647 with a warning. The `kuvafleet.failure-threshold` and `kuvafleet.timeout-ms` labels follow the same rule, except invalid or `0` values are silently ignored.

---

### Deregistration

- **Stopped / crashing containers:** KuvaFleet keeps them monitored so Kuvasz can flag them as **DOWN** and send alerts. Unmonitored one-shot containers that have already exited cleanly (`Exited (0)`) are skipped when `SKIP_EXITED_CLEAN=true`, unless opted in with `kuvafleet.ignore: "false"`.
- **Destroyed containers (`docker rm`):** When `AUTO_DEREGISTER=true` (the default), KuvaFleet automatically deletes their monitors from Kuvasz on the next sync.
- **Ignored containers:** When `AUTO_DEREGISTER=true` (the default), adding `kuvafleet.ignore: "true"` purges the monitor from Kuvasz.
- **Duplicate monitors:** When `AUTO_DEREGISTER=true`, if multiple KuvaFleet-managed monitors exist for the same container on `KUVASZ_DOCKER_HOST`, KuvaFleet keeps the lowest-ID managed monitor and deletes the extras. If a hand-made monitor already exists for that container, KuvaFleet removes any KuvaFleet-managed duplicates and leaves the hand-made monitor intact.
- **Ownership:** KuvaFleet deletes only monitors created by KuvaFleet, which carry `metaValues.managedBy: "kuvafleet"`. Monitors you created by hand in Kuvasz are never deleted, even for containers that are gone, stopped or ignored.
- **Read-only monitors:** If Kuvasz manages monitors through its YAML configuration file, the REST API is read-only (HTTP 405). KuvaFleet cannot create or delete monitors in that mode.

---

### Optional Container Labels

You don't need any labels to get started. If you want fine-grained control over specific containers, attach any of these:

```yaml
services:
  my-app:
    image: my-app:latest
    labels:
      # Ignore this container completely
      kuvafleet.ignore: "true"

      # Force-monitor a container (for example, overriding SKIP_SABLIER=true, SKIP_EXITED_CLEAN=true, or IGNORE_GROUPS)
      kuvafleet.ignore: "false"

      # Override the display name in Kuvasz
      kuvafleet.name: "Production API"

      # Override the category in Kuvasz
      kuvafleet.group: "Backend Services"

      # Override the check interval (seconds, minimum 5)
      kuvafleet.interval: "120"

      # Override attached Kuvasz integration IDs (comma-separated; "" clears DEFAULT_INTEGRATIONS)
      kuvafleet.integrations: "slack:ops,discord:alerts"

      # Override consecutive failed checks before alerting (positive integer)
      kuvafleet.failure-threshold: "3"

      # Override Docker check timeout in milliseconds (positive integer)
      kuvafleet.timeout-ms: "5000"

      # Override METRICS_HISTORY_ENABLED for this container
      kuvafleet.metrics: "true"

      # Override RESTART_ALERT_ENABLED for this container
      kuvafleet.restart-alert: "false"
```

KuvaFleet reconciles monitor labels (`kuvafleet.name`, `kuvafleet.group`, `kuvafleet.interval`, `kuvafleet.integrations`, `kuvafleet.failure-threshold`, `kuvafleet.timeout-ms`, `kuvafleet.metrics`, `kuvafleet.restart-alert`) and global defaults (`DEFAULT_GROUP`, `DEFAULT_INTERVAL`, `DEFAULT_INTEGRATIONS`, `FAILURE_COUNT_THRESHOLD`, `TIMEOUT_MS`, `METRICS_HISTORY_ENABLED`, `RESTART_ALERT_ENABLED`) on existing KuvaFleet-managed monitors via `PATCH /api/v2/docker-monitors/{id}`, preserving uptime and metrics history. Optional fields (`DEFAULT_INTEGRATIONS`, `FAILURE_COUNT_THRESHOLD`, `TIMEOUT_MS`) are omitted when unset so Kuvasz defaults and existing values are not overwritten (set `kuvafleet.integrations: ""` to explicitly clear integrations on a container). Hand-made monitors are never modified.

---

## License

[DBAD](LICENSE) (Don't Be a Dick Public License).
