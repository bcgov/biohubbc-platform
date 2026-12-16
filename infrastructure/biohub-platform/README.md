# BioHub BC Umbrella Chart

This is an umbrella Helm chart that deploys all BioHub BC components together:

1. **app** - React frontend application
2. **database** - PostgreSQL database with PostGIS. Off by default and enabled only for PR previews; static environments use the separate Crunchy Postgres release (`infrastructure/crunchy-db`)
3. **database-setup** - Database initialization and migration job
4. **api** - Node.js API server
5. **queue** - Background job worker
6. **martin** - Vector tile server plus its authenticating Martin Gateway, serving map tiles directly from PostGIS

**Ordering.** Helm applies every manifest in the release in one pass, sorted by kind — it has no way
to sequence subcharts, so the `database-setup` Job runs *concurrently* with the Deployments that
depend on it. Components that cannot start before it has finished wait for themselves, with an
initContainer that polls for the state they need: the api waits for the database, and martin waits
for its tile functions to exist. Because those waits hold the pods in `Init`, a `helm upgrade --wait`
transitively waits for `database-setup` as well.

## Usage

### Install the umbrella chart

```bash
# For development
helm install biohub-platform ./biohub-platform -f values-dev.yaml

# For test
helm install biohub-platform ./biohub-platform -f values-test.yaml

# For production
helm install biohub-platform ./biohub-platform -f values-prod.yaml

# For PR environment
helm install biohub-platform ./biohub-platform -f values-pr.yaml
```

### Update dependencies

Before deploying, make sure to update the chart dependencies:

```bash
helm dependency update ./biohub-platform
```

### Upgrade existing deployment

```bash
helm upgrade biohub-platform ./biohub-platform -f values-dev.yaml
```

## Component Configuration

Each component can be enabled/disabled by setting the appropriate flag in the values file:

```yaml
app:
  enabled: true

database:
  enabled: true

database-setup:
  enabled: true

api:
  enabled: true

queue:
  enabled: true

martin:
  enabled: true
```

When `martin.enabled` is `false`, no Martin resources are rendered.

## Values Files

- `values.yaml` - Default values
- `values-dev.yaml` - Development environment
- `values-test.yaml` - Test environment
- `values-prod.yaml` - Production environment
- `values-pr.yaml` - PR environment

## Individual Chart Values

Component-specific values are passed through to the individual charts. Each component section in the values file corresponds to the values for that specific chart.

For example, to configure the database component:

```yaml
database:
  enabled: true
  environment:
    name: dev
    id: deploy
  app:
    nodeEnv: development
  replicas: 1
  resources:
    requests:
      cpu: 50m
      memory: 100Mi
    limits:
      cpu: 600m
      memory: 4Gi
  persistence:
    size: 3Gi
```

## Martin (vector tiles)

Martin serves map vector tiles directly from PostGIS. The intended request flow is:

```
MapLibre → Martin Gateway (authentication) → Martin → PostGIS
```

Tile response bodies never pass through the Node API. The API only issues short lived tile tokens;
the Martin Gateway (SIMSBIOHUB-1102) verifies them and proxies the request to Martin.

### OpenShift

- Deployed through this umbrella chart (not as a separate Helm release), gated by `martin.enabled`.
- **One pod, two containers.** The `martin-gateway` container is the only public entry point; `martin`
  binds `127.0.0.1` and has no container port, no Service, and no `Route`, so it is unreachable from
  elsewhere in the cluster by construction.
- The gateway is exposed by a **path based `Route` on the app's own hostname** (`/martin`), so tile
  requests are same origin with the frontend and need no CORS handling.
- Automatic publication of PostgreSQL tables and functions is disabled. Only explicitly configured
  function sources are served: `search` (authorized search-result tiles).
- Data visibility is enforced in SQL when a tile is generated, not by the gateway. A tile token
  carries only an opaque context id; the access class, security scopes and matching feature ids stay
  server-side, so a client cannot widen its own access by editing a token.
- Connects as a dedicated least-privilege `martin` role with no table privileges.
- Tile tokens are RS256. The api mounts the **private** signing key (`martin-token-private`); the
  gateway mounts only the **public** verification keys (`martin-token-public`). Both secrets are created
  manually per namespace before deploying — see [`infrastructure/martin/README.md`](../martin/README.md).

Configurable via `biohub-platform-martin` values: image repository/tag/pullPolicy, replica count,
CPU and memory requests and limits, service port, and the Martin configuration itself
(`app.martin.*`). Changing the Martin configuration rolls the pods through a `checksum/config`
annotation. See [`infrastructure/martin/README.md`](../martin/README.md) for the full reference.

> **Ordering:** in DEV/TEST/PROD the `infrastructure/crunchy-db` chart must be upgraded **before**
> Martin is deployed to that environment, so the Postgres Operator has created the `martin` role and
> its `<cluster>-pguser-martin` secret.

### Local development

The Martin stack runs in Docker Compose alongside the other local services:

```bash
make martin-gateway
```

That starts the signing keypair generator, Martin, and the Martin Gateway:

| URL | Purpose |
| --- | --- |
| `http://localhost:6300/health` | Martin Gateway health, used by the pod probes |
| `http://localhost:6300/martin/{source}/{z}/{x}/{y}` | Authenticated tiles (requires a Bearer tile token) |
| `http://localhost:3000/catalog` | Martin's published sources (local only; empty until SIMSBIOHUB-1103 adds `search`) |

Mint a token from the api. Martin publishes no sources until SIMSBIOHUB-1103, so the authenticated
request returns `404` here rather than a tile:

```bash
TOKEN=$(curl -s -X POST http://localhost:6200/api/martin/token | jq -r .token)
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" \
  http://localhost:6300/martin/search/5/5/11
```

Unlike OpenShift, Martin's own port is published locally to make debugging easier.

Required local variables are documented in `env_config/env.docker`: `MARTIN_VERSION`, `MARTIN_PORT`,
`DB_USER_MARTIN`, `DB_USER_MARTIN_PASS`, and the Martin Gateway's `MARTIN_*` / `RATE_LIMIT_*` settings.
Local Martin configuration is defined inline in the `martin-config` entry of the top level `configs:`
block in `compose.yml`, and uses the same source-publication policy and a compatible image version to
the deployed configuration. Environment specific differences (host port exposure,
resources, TLS mode, and the database role source) are explicit in `.env` and the values files.

## BC Notify (email)

The api and the queue send email through [BC Notify](https://github.com/bcgov/common-notify): the api
for secure document access requests, the queue to tell administrators about each new ticket. The
gateway URL and request timeout are values (`bcNotify.apiUrl` and `bcNotify.requestTimeoutMs` under both
`biohub-platform-api.app` and `biohub-platform-queue.app` in each `values-<env>.yaml`). The API key and
the administrators' addresses are secrets, created manually in each namespace:

| Secret | Key | Read by | Holds |
| --- | --- | --- | --- |
| `bc-notify-api-key` | `key` | api, queue | The API key issued by the Notify tenant that serves `bcNotify.apiUrl` |
| `bc-notify-admin-recipients` | `recipients` | api, queue | Comma-separated administrator addresses (at most 100) |

Both secrets are referenced as optional, so pods start without them; a send then fails with an error
naming the missing variable. PR previews run in `a0ec71-dev` and read its `bc-notify-api-key`, but
`values-pr.yaml` clears the recipients secret name for both the api and the queue, so previews send no
new-ticket email and reject secure document access requests.

Create or update the secrets in `a0ec71-dev`, `a0ec71-test` and `a0ec71-prod`. Reading the values
with `read -rs` keeps them out of the shell history:

```bash
read -rs BC_NOTIFY_API_KEY
oc create secret generic bc-notify-api-key --from-literal=key="$BC_NOTIFY_API_KEY" -n <namespace>

read -r BC_NOTIFY_ADMIN_RECIPIENTS
oc create secret generic bc-notify-admin-recipients \
  --from-literal=recipients="$BC_NOTIFY_ADMIN_RECIPIENTS" -n <namespace>
```

Environment variables from a secret are read when a container starts, so restart the api and queue
deployments (`oc get deployments -n <namespace>` lists them) after creating or changing either secret:

```bash
oc rollout restart deployment/<api-deployment> deployment/<queue-deployment> -n <namespace>
```

Outside production a Notify tenant delivers only to addresses on its safelist, so a tenant's
non-production recipients must be safelisted in the Notify UI first.

### New ticket email

With administrator recipients configured, creating a ticket queues a `ticket-created-notification` job
in the same transaction, and the queue worker emails the recipients a link to the ticket. The worker
builds the email in code (`api/src/queue/jobs/ticket-created-notification-message.ts`) and sends it
inline; it uses no stored Notify template. The worker links to `APP_HOST`, which the queue chart sets
from `biohub-platform-queue.app.appHost`.

To keep the same email as a template in a Notify tenant, for previews or reuse, create one with these
values:

| Field | Value |
| --- | --- |
| Template title | `BioHub: New ticket notification` |
| Template type | Email |
| Subject line of the email | `BioHub: new ticket {{ticketSlug}}` |
| Syntax type | Handlebars |

Template body:

```text
A new ticket was created in BioHub.

Subject: {{ticketSubject}}

Created: {{createdAt}}

Link: [{{ticketUrl}}]({{ticketUrl}})
```

A stored template's body is rendered as Markdown, so each line is its own paragraph and the link is
written out. Preview values: `ticketSlug` `04900001`, `ticketSubject` `New Submission`, `createdAt`
`2026-12-06 10:15 Pacific Time`, `ticketUrl`
`https://biohub-platform.apps.silver.devops.gov.bc.ca/admin/tickets/00000000-0000-0000-0000-000000000000`.
