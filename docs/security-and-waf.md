# Security and WAF

Anyone who has the token can read and change the whole database. This guide shows how to protect it. Replace `db.example.com` and `example.com` with your hostname and zone in all examples.

## Overview

| Path | Protection |
|---|---|
| `/v2` | Rate limit. Clients request this path without a token to check the protocol version. The response contains no data, and D1 is not used. |
| `/v2/pipeline` | Rate limit, then the token in the `Authorization` header |
| Everything else | Not routed to the Worker, which would respond with `404` |

The Worker checks a pipeline request in this order: rate limit, method, token, body size, and only then the content. A request without the correct token cannot make it read the body or use D1.

The firewall rules below are an additional layer. They reject unwanted requests before these invoke the Worker, but the server does not depend on them.

## The token

`AUTH_TOKEN` is the only credential. The server refuses to work with a token of less than 32 bytes and responds with `AUTH_MISCONFIGURED`. Generate a random one and store it as a secret:

```sh
openssl rand -base64 48
pnpm wrangler secret put AUTH_TOKEN
```

Never put the token into `wrangler.jsonc`, source code or tickets. For local development, use `.dev.vars`, which Git ignores.

To verify a request, the Worker hashes both the received and the configured token with SHA-256 and compares the two digests with `crypto.subtle.timingSafeEqual()`. The response time therefore reveals neither how much of a guess was correct nor how long the token is.

The token grants full access. There are no read-only tokens. Keep it on servers: a token in a website or mobile app is public.

### Redaction

The Worker never logs the `Authorization` header. If an unexpected error contains Bearer credentials, they are replaced with `<REDACTED_TOKEN>` in the logs and in the response.

## Explicit routes

List both paths in `wrangler.jsonc`, so that requests to any other path never invoke the Worker and are not billed:

```jsonc
"workers_dev": false,
"preview_urls": false,
"routes": [
  { "pattern": "db.example.com/v2", "zone_name": "example.com" },
  { "pattern": "db.example.com/v2/pipeline", "zone_name": "example.com" }
],
```

Keep `workers_dev` and `preview_urls` disabled. Firewall rules apply to your zone, and either address would bypass them.

Unlike a custom domain, routes do not create a DNS record. Add one in your zone:

| Type | Name | Content | Proxy status |
|---|---|---|---|
| `AAAA` | `db` | `100::` | Proxied |

`100::` is a reserved address that discards all traffic. Cloudflare answers the two routes with the Worker, and every other path fails with a Cloudflare error, because there is no server behind the record.

## WAF custom rules

Create these rules under **Security** in your zone, with the action **Block**. They use two of the five custom rules that the Free plan includes.

### Rule 1: Block unknown paths and methods

```txt
http.host eq "db.example.com" and not (
  (http.request.method eq "GET" and http.request.uri.path eq "/v2") or
  (http.request.method in {"POST" "OPTIONS"} and http.request.uri.path eq "/v2/pipeline")
)
```

The version check must be allowed without a token. `OPTIONS` is only needed if browsers use the server directly.

### Rule 2: Block pipeline requests without a token

```txt
http.host eq "db.example.com" and
http.request.method eq "POST" and
http.request.uri.path eq "/v2/pipeline" and
not has_key(http.request.headers, "authorization")
```

If you change this rule:

- The keys of `http.request.headers` are always in lowercase, so this check works for every client. `http.request.headers.names` keeps the original case. A comparison with `"authorization"` would block HTTP/1.1 clients that send `Authorization`.
- Do not apply it to `OPTIONS`. Browsers send preflight requests without the header.
- Do not compare the header value. The token must not appear in firewall rules.

### Test the rules

```sh
# Allowed: 200
curl --include https://db.example.com/v2

# Allowed by the firewall, rejected by the Worker: 401 with a JSON body
curl --include --request POST --header "Authorization: Bearer invalid" \
  https://db.example.com/v2/pipeline

# Blocked by the firewall: 403 with an HTML body
curl --include --request POST https://db.example.com/v2/pipeline
curl --include https://db.example.com/unknown
```

## Rate limit

The Worker counts requests with a Cloudflare [rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/):

| Binding | Counts | Default | Switch |
|---|---|---|---|
| `HTTP_IP_RATE_LIMITER` | Requests to `/v2` and `/v2/pipeline` per client address | 600 per 60 seconds | `HTTP_IP_RATE_LIMIT_ENABLED` |

A request that exceeds the limit fails with status `429` and the error code `RATE_LIMITED`. Preflight requests (`OPTIONS`) are exempt.

All addresses of an IPv6 `/64` network count as one client, because a single customer usually controls the whole network. An IPv4 address counts on its own, also in its IPv6 form such as `::ffff:192.0.2.1`.

### Change or disable the limit

Edit `wrangler.jsonc` and deploy again:

```jsonc
"vars": {
  // Turns the limit off. "0" and "off" have the same effect.
  "HTTP_IP_RATE_LIMIT_ENABLED": "false"
},
"ratelimits": [
  {
    "name": "HTTP_IP_RATE_LIMITER",
    "namespace_id": "1001",
    // `limit` is any positive integer. `period` must be 10 or 60 seconds.
    "simple": { "limit": 2000, "period": 60 }
  }
]
```

The limit is active unless its switch is `false`, `0` or `off`. If you deploy this server several times in one Cloudflare account, give every deployment its own `namespace_id`. Workers with the same ID share their counters.

For local development, set the switch in `.dev.vars` instead.

### What to consider

- The counts are approximate, and every Cloudflare location counts on its own. The limit protects the server from floods, but it is not suitable as an exact quota.
- Users behind the same company network or mobile carrier may share an IPv4 address. Raise the limit, or disable it, if legitimate users are rejected.
- Clients that run on Cloudflare Workers in another zone all have the same address. Raise the limit in this case, too.
- Rejected requests still count as Worker invocations. To stop a large attack before it reaches the Worker, use a WAF rate limiting rule.

## Rotating AUTH_TOKEN

Rotate the token regularly, and whenever someone who knew it leaves. The server accepts a single token, so clients that still use the old one fail with `401` until they are updated:

- [ ] Generate a new token with `openssl rand -base64 48`.
- [ ] Prepare the change in every application, but do not deploy it yet.
- [ ] Run `pnpm wrangler secret put AUTH_TOKEN` and enter the new token. This deploys the Worker with the new secret, so the old token stops working within seconds.
- [ ] Deploy the applications.
- [ ] Check that a request with the old token fails with `401`.

If the token has leaked, replace it at once and update the applications afterwards. Then check the database for unexpected changes. [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) can restore an earlier state.
