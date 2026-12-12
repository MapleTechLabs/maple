# Model provider

Settings -> **AI -> Model provider** decides which model runs investigations and pull request
reviews. It is per organization: one workspace's choice does not change another's, and nothing here
touches the deployment's environment variables.

| Choice | Who pays | What you paste |
|---|---|---|
| **Maple managed** | your Maple plan | nothing |
| **Your OpenRouter key** | your OpenRouter account | an `sk-or-v1-...` key |
| **Your OpenAI key** | your OpenAI account | `sk-...` |
| **Your Anthropic key** | your Anthropic account | `sk-ant-...` |
| **Other endpoint** | your gateway / provider | a key or workload identity, plus the URL and shape |

Leaving the choice on **Maple managed** stores nothing: the row is deleted and the run uses the
deployment's key. Keys are sealed (AES-GCM, bound to your org) before they touch the database, and
only the last four characters are ever read back.

The permission is **Manage model provider keys**. Admin holds it; a custom role needs it ticked in
Settings -> Members -> Roles. Without it the section shows a note instead of the cards.

## API key setup

1. **Create the key at the provider.**
   - OpenRouter: <https://openrouter.ai/settings/keys>
   - OpenAI: <https://platform.openai.com/api-keys>
   - Anthropic: <https://console.anthropic.com/settings/keys>
2. **Pick the provider card**, paste the key, optionally set a model id, hit **Save provider**.
3. **Leave the model id empty** to use the deployment's default for that provider
   (`gpt-*` for OpenAI, `claude-sonnet-*` for Anthropic, the triage model for OpenRouter). Set it to
   pin an exact model, e.g. `gpt-5.6` or `claude-sonnet-5-5`.
4. **Check it took**: the card gains an **In use** badge and the read below it shows your provider.

Maple reads the key back masked, so re-saving without retyping keeps the stored one.

## Your own endpoint

**Other OpenAI- or Anthropic-shaped endpoint** covers anything that speaks one of those two APIs: a
gateway (LiteLLM, OpenRouter-compatible proxies, vLLM), a regional endpoint, or a vendor like ZAI
that exposes an OpenAI-compatible URL.

- **OpenAI shape** — base URL includes the version segment, the client appends `/chat/completions`:

  | Provider | Base URL |
  |---|---|
  | OpenAI | `https://api.openai.com/v1` |
  | ZAI / any OpenAI-compatible gateway | `https://<their-host>/v1` |
  | vLLM / llama.cpp server | `http://<host>:8000/v1` |

- **Anthropic shape** — base URL is the API root, the client appends `/v1/messages`:

  | Provider | Base URL |
  |---|---|
  | Anthropic | `https://api.anthropic.com` |
  | An Anthropic-compatible gateway | `https://<their-host>` |

The **shape** decides the wire format and is not cosmetic: the Anthropic shape gets prompt caching
and strict tool schemas, the OpenAI shape does not. Point an Anthropic endpoint at the OpenAI shape
and the run fails at the first call.

Put the endpoint URL in **Endpoint URL**, the model id the endpoint expects in **Model id** (a custom
endpoint has no default, so this is required for a good result), and the key in **API key**.

## Workload identity federation

Instead of storing a key, Maple can mint a short-lived OIDC token for each run and let the endpoint
exchange it. **Nothing is stored** — no secret reaches the database.

Enable it by picking **Workload identity** in the card and saving. Maple then publishes:

| What | Value |
|---|---|
| Issuer | `{MAPLE_API_BASE_URL}/oidc/models` — e.g. `https://monitoring.example.com/_api/oidc/models` |
| Discovery | `{issuer}/.well-known/openid-configuration` |
| JWKS | `{issuer}/jwks.json` |
| Audience | `maple-models` (a fixed string, never the endpoint URL) |
| Algorithm | RS256 |
| Lifetime | 900 seconds, minted per run |
| Subject | `org:<orgId>:<provider>:model` |

The signing key is the same one the deployment already uses for AWS federation, so a deployment that
already serves `/oidc/aws` needs no new secret. If the deployment has no
`MAPLE_AWS_OIDC_SIGNING_KEY`, saving workload identity fails loudly rather than quietly falling
back to a key — paste an API key instead.

The full contract — every claim, the three URLs, and recipes for a gateway, Vault, AWS, GCP and Azure — is in [`workload-identity.md`](workload-identity.md).

### Trusting the token at your endpoint

Anything that validates a JWT can accept it. Fetch the discovery document, cache the JWKS, and check:

- `iss` equals the issuer above, exactly;
- `aud` contains `maple-models`;
- `exp` is in the future;
- `sub` starts with `org:`.

A ten-line verifier (any JWT library, the JWKS above):

```python
import jwt, requests                      # pip install pyjwt cryptography requests
from jwt.algorithms import RSAAlgorithm

ISSUER = "https://monitoring.example.com/_api/oidc/models"
jwks = requests.get(f"{ISSUER}/jwks.json", timeout=10).json()

header = jwt.get_unverified_header(token)                       # pick by kid: keys rotate
key = next(k for k in jwks["keys"] if k.get("kid") == header.get("kid"))
claims = jwt.decode(token, RSAAlgorithm.from_jwk(key), algorithms=["RS256"],
                    audience="maple-models", issuer=ISSUER)

assert claims["sub"].startswith("org:")
```

At a gateway you run (LiteLLM, Envoy, a small proxy), the usual shape is: read the `Authorization:
Bearer <token>` header, verify it as above, then forward the request with your own upstream key.

**OpenAI and Anthropic do not accept third-party OIDC today** — their APIs take their own keys. Use
**Your OpenAI key** / **Your Anthropic key** for those, and workload identity for a gateway or a
provider that supports federation (an AWS/Azure/Cloudflare endpoint you configure).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "Your role doesn't allow this" on save | your role lacks **Manage model provider keys** | Admin holds it; tick it on a custom role, or switch the member to Admin |
| "This deployment cannot sign workload identity tokens" | no `MAPLE_AWS_OIDC_SIGNING_KEY` | use an API key, or have the deployment set the key |
| A run fails with a 401 from the endpoint | key revoked, or the endpoint URL is the wrong shape | re-save the key, check the shape and the base URL |
| The AI tab shows a note instead of the cards | same permission as the first row | as above |
