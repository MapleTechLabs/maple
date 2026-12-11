# Workload identity federation

Maple can call your model endpoint with a **short-lived OIDC token it signs**, instead of a stored
API key. Nothing is written to the database: a token is minted for each run, lives 900 seconds, and
is presented as `Authorization: Bearer <token>`.

This page is the contract and the recipes for the other side. If you only want a key, ignore it.

## The contract

The token is a plain JWT. Its header and claims are the whole interface:

| Header | Value |
|---|---|
| `alg` | `RS256` |
| `typ` | `JWT` |
| `kid` | the signing key's RFC 7638 thumbprint (changes only when the key is rotated) |

| Claim | Value |
|---|---|
| `iss` | `{MAPLE_API_BASE_URL}/oidc/models` — exactly, including the path |
| `aud` | `maple-models` — one fixed string, never the endpoint URL |
| `sub` | `org:<provider>:model`, e.g. `org:openai:model`, `org:custom:model` |
| `iat` | issued at, seconds since epoch |
| `exp` | `iat + 900` |

There are no other claims. In particular the token carries **no account, email or org identifier**:
`sub` says "Maple, calling a model endpoint". Trust is per issuer and audience, and every
organization that configures the same gateway presents an indistinguishable token — so a gateway
shared by several Maple organizations cannot tell them apart. If you need that, terminate each
organization at its own endpoint URL or path and pin the trust there.

## The three URLs

All three derive from the deployment's `MAPLE_API_BASE_URL`. For a deployment at
`https://monitoring.noovoleum.dev/_api`:

| What | URL |
|---|---|
| Issuer (`iss`) | `https://monitoring.noovoleum.dev/_api/oidc/models` |
| Discovery | `https://monitoring.noovoleum.dev/_api/oidc/models/.well-known/openid-configuration` |
| JWKS | `https://monitoring.noovoleum.dev/_api/oidc/models/jwks.json` |

The same key also signs the AWS endpoint in `docs/integrations/aws.md`; this is a second issuer path
on it, so a deployment that already serves `/oidc/aws` needs no new secret.

Check they answer before configuring anything else:

```bash
curl -s "$ISSUER/.well-known/openid-configuration" | jq .
curl -s "$ISSUER/jwks.json" | jq '.keys[] | {kid, alg, kty}'
```

A `404` means the deployment has no `MAPLE_AWS_OIDC_SIGNING_KEY`; the settings page refuses to save
workload identity in that case rather than falling back to a key.

## Where Maple serves OIDC

Four separate surfaces, easy to confuse. Only the last two are issuers — the first two are Maple as a
*client* and as an *OAuth server* for MCP:

| Surface | Paths | What it is |
|---|---|---|
| Self-hosted sign-in | `GET /api/auth/oidc/start`, `GET /api/auth/oidc/callback` | Maple as an **OIDC client**: authorization code + PKCE + nonce against `MAPLE_OIDC_ISSUER` (Zitadel, Authentik, Keycloak). Configured by `MAPLE_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_SCOPES`, `_ROLES_CLAIM`, `_ADMIN_ROLE`, `_VIEWER_ROLE`. Source: `apps/selfhost/src/oidc.ts` |
| OAuth server for MCP | `/.well-known/oauth-authorization-server`, `/oauth/authorize`, `/oauth/token`, `/register`, `/revocation` | Maple as an **OAuth 2.1 authorization server** for MCP clients: dynamic client registration, PKCE `S256`, public clients (`token_endpoint_auth_methods_supported: ["none"]`) |
| AWS federation issuer | `GET /oidc/aws/.well-known/openid-configuration`, `/oidc/aws/jwks.json` | `aud = sts.amazonaws.com`, 300 s. See `docs/integrations/aws.md` |
| Model federation issuer | `GET /oidc/models/.well-known/openid-configuration`, `/oidc/models/jwks.json` | `aud = maple-models`, 900 s — the one the provider cards use |

Both issuers are **404 until the deployment sets `MAPLE_AWS_OIDC_SIGNING_KEY`** (a PKCS#8 RSA private
key): the routes are compiled in, they refuse to serve a key they do not have. A 404 on
`/oidc/models/...` therefore means "this deployment cannot federate", not "this build lacks the
feature" — check the variable before assuming a version problem.

Maple is not a general-purpose identity provider: it signs **machine** tokens (a fixed `sub`, no
`userinfo`, no user claims). Human identity is delegated to the IdP you configure above.

## Registering — pick your endpoint

### A gateway you run

Any process that can verify a JWT works. Verify once per request, cache the JWKS, and do not call the
discovery document per request.

```python
# pip install pyjwt cryptography requests
import jwt, requests, time
from jwt.algorithms import RSAAlgorithm

ISSUER, AUDIENCE = "https://monitoring.noovoleum.dev/_api/oidc/models", "maple-models"
_jwks, _fetched = {}, 0.0

def verify(token: str) -> dict:
    global _jwks, _fetched
    if time.time() - _fetched > 3600:                       # rotate hourly; keys rotate rarely
        _jwks = requests.get(f"{ISSUER}/jwks.json", timeout=10).json()
        _fetched = time.time()
    kid = jwt.get_unverified_header(token).get("kid")
    key = next(k for k in _jwks["keys"] if k.get("kid") == kid)
    return jwt.decode(
        token, RSAAlgorithm.from_jwk(key), algorithms=["RS256"],
        audience=AUDIENCE, issuer=ISSUER,
        options={"require": ["exp", "iat", "iss", "aud", "sub"]},
    )
```

The checks that matter, in order: `alg` is `RS256` (never trust the header's algorithm blindly),
`kid` matches a key in the JWKS, signature verifies, `iss` equals your issuer string **character for
character**, `aud` contains `maple-models`, `exp` is in the future. Allow at most a minute of clock
skew.

With **LiteLLM** in front of the provider, the simplest wiring is a pre-call hook that runs the
verifier above and rejects with 401; the upstream key stays inside the gateway.

### HashiCorp Vault (JWT auth)

Vault brokers the real provider credential and Maple only ever holds the token:

```bash
vault auth enable jwt
vault write auth/jwt/config   oidc_discovery_url="$ISSUER"   bound_issuer="$ISSUER"

vault write auth/jwt/role/maple-models   role_type=jwt   bound_audiences=maple-models   bound_subject="org:custom:model"   user_claim=sub   token_policies=model-calls   token_ttl=15m
```

`bound_subject` pins the exact `sub`; use `bound_claims` with a glob if you accept several providers.

### AWS (IAM OIDC provider)

AWS accepts any OIDC issuer, which makes the token usable in a trust policy or an API Gateway
authorizer:

```bash
aws iam create-open-id-connect-provider   --url "$ISSUER"   --client-id-list maple-models   --thumbprint-list "$(openssl s_client -servername monitoring.noovoleum.dev \
      -connect monitoring.noovoleum.dev:443 </dev/null 2>/dev/null \
      | openssl x509 -fingerprint -noout -sha1 | cut -d= -f2 | tr -d ':')"
```

Trust policy on the role Maple's calls should assume:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::<account>:oidc-provider/monitoring.noovoleum.dev/_api/oidc/models" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": { "monitoring.noovoleum.dev/_api/oidc/models:aud": "maple-models" },
      "StringLike":   { "monitoring.noovoleum.dev/_api/oidc/models:sub": "org:*:model" }
    }
  }]
}
```

### Google Cloud (Workload Identity Federation)

```bash
gcloud iam workload-identity-pools providers create-oidc maple-models \
  --location=global --workload-identity-pool=maple \
  --issuer-uri="$ISSUER" \
  --allowed-audiences=maple-models \
  --attribute-mapping="google.subject=assertion.sub"
```

Then grant the pool principal `roles/iam.workloadIdentityUser` on the service account your model
endpoint uses.

### Azure (federated credential on an app registration)

```bash
az ad app federated-credential create --id <appId> --parameters '{
  "name": "maple-models",
  "issuer": "'"$ISSUER"'",
  "subject": "org:custom:model",
  "audiences": ["maple-models"]
}'
```

Azure matches `subject` exactly, so create one federated credential per `sub` you accept.

## Turn it on in Maple

1. Settings → **AI** → pick your provider card (OpenAI, Anthropic or **Other endpoint**).
2. Choose **Workload identity** instead of **API key**. For a custom endpoint, also set the URL and
   the shape.
3. **Save provider.** Maple stores no secret; the row records only that the org federates.
4. Run something that calls the model (an investigation, a PR review) and watch your endpoint's logs
   for the `Authorization` header and a `sub` of `org:<provider>:model`.

The settings page shows the issuer and audience to copy — they come from the deployment, so they are
always correct for that instance.

## Failure modes

| What you see | Cause | Fix |
|---|---|---|
| `409 model_provider_federation_unavailable` on save | deployment has no signing key | use an API key, or set `MAPLE_AWS_OIDC_SIGNING_KEY` |
| `401` at your endpoint, signature fails | wrong key, or the JWKS was cached across a rotation | refetch the JWKS on an unknown `kid` |
| `401`, `iss` mismatch | a trailing slash, or `http://` vs `https://`, or the `/oidc/models` path missing | compare with the discovery document |
| `401`, `aud` mismatch | the gateway checks against the endpoint URL instead of `maple-models` | pin the fixed audience |
| `401`, `sub` mismatch | Vault/Azure pin `sub` exactly | use `org:<provider>:model` for the card you picked |
| Token rejected after 15 minutes idle | tokens are per run and last 900 s | nothing to refresh: each run mints a new one |

## Why it is built this way

The audience is a constant rather than the endpoint URL so that moving a gateway does not invalidate
every organization's configuration, and the issuer lives under the one key the deployment already
signs with so federation costs no new secret. A token is minted per run, never cached, so a leak has a
900-second blast radius.
