# API v1

Use your deployment's `PUBLIC_ORIGIN` as the base for every route below. For
client package and feed requirements, see [platform support](platform-support.md).

Errors use `{error:{code,message,requestId}}`. Credentials belong in Authorization headers or request JSON, never package URLs. Responses containing identity, client secrets or customer data are `Cache-Control: no-store`. Requests have IDs and rate limits. No legacy unscoped licensing routes exist.

Activation status (`GET` and `HEAD /activation`) has a shared 60-request-per-minute IP
admission limit. Other installation-token routes retain a 1,000-request-per-minute
aggregate IP ceiling alongside their per-installation route budgets. IPv6
addresses are grouped by `/64`; throttled responses include `Retry-After`.

For task walkthroughs, start with [client integration](client-integration.md),
[seller guide](seller-guide.md), [CLI](cli.md), or [outgoing webhooks](webhooks.md).
The route tables below are relative to their stated prefix. `:tenant` is a
public workspace slug; a route parameter such as `:id` is the returned resource
ID. Do not substitute an internal tenant ID for its public slug.

## Credential selection and scopes

| Credential           | Authentication                           | Applies to                                                      |
| -------------------- | ---------------------------------------- | --------------------------------------------------------------- |
| Customer license key | JSON `key` in activation request         | One product's activation; never a seller credential.            |
| Installation token   | `Authorization: Bearer ACTIVATION_TOKEN` | Status, native feeds, protected packages and self-deactivation. |
| Buyer session        | Tenant-specific HttpOnly cookie          | Own licenses, downloads, billing, notices and privacy.          |
| Seller session       | Seller HttpOnly cookie                   | Owned workspaces and interactive owner-only actions.            |
| Seller API key       | `Authorization: Bearer DE-TK-...`        | Explicit tenant-bound scopes, expiry and revocation.            |
| Operator token       | Independent Bearer token                 | `/api/v1/operator`, separate from tenant routes.                |

Publication rechecks API-key revocation, expiration and `releases:write` scope
inside its final database transaction. Revoking a key cancels uploads still
being transferred or verified; an already committed release remains published.

| Seller key scope    | Operations                                                                            |
| ------------------- | ------------------------------------------------------------------------------------- |
| `read`              | Overview, prices, promotions, licenses, analytics, safe jobs, features, and eligible health reads. |
| `catalog:write`     | Save products and plan mappings.                                                      |
| `releases:write`    | Publish ZIPs/assets and withdraw releases.                                            |
| `licenses:write`    | Issue complimentary licenses, update license notes and complimentary limits, set or clear seller revocation, and create enabled local purchase fixtures. |
| `billing:reconcile` | Queue reconciliation, run tenant jobs and retry work/email.                           |
| `operations:write`  | Update operating settings and manage eligible webhook endpoints/deliveries.           |
| `data:export`       | Export filtered licenses and create, download, or delete encrypted workspace exports. |

An allowed scope does not bypass ownership, paid capability or interactive-only
requirements. Keys default to `read` plus `releases:write` for 90 days, with a
maximum lifetime of 365 days. The service returns a raw key once. Prefix, scope,
expiry and last-used metadata can be listed later; raw keys/hashes cannot.

Use `Origin: PUBLIC_ORIGIN` and `X-CSRF-Token` for authenticated browser
mutations, using the CSRF value from the matching seller or buyer `/me`.
Sensitive seller browser actions also require their purpose-specific proof.
API keys do not use cookie CSRF or browser proofs, but cannot call owner-only
endpoints. Export ciphertext GETs are an explicit cookie-CSRF exception described
under portability below.

## Requests, responses and failures

JSON requests use `Content-Type: application/json`. Schemas reject unsupported
fields on strict request objects. Uploads use the raw media types documented
below; they are not multipart form requests. Activation/status `paidThrough` and
most business timestamps are Unix milliseconds. Outgoing webhook timestamp
headers use seconds; report days are UTC `YYYY-MM-DD` strings.

| Status | Meaning                                                                     |
| ------ | --------------------------------------------------------------------------- |
| 204    | No update offer; do not parse a JSON body.                                  |
| 400    | Invalid request, metadata, target or activation input.                      |
| 401    | Missing/invalid/revoked credentials or required sign-in.                    |
| 403    | Scope, ownership, current entitlement, capacity or paid capability denied.  |
| 404    | Resource unavailable within the authorized workspace.                       |
| 409    | Identity binding, immutable publication or other state conflict.            |
| 413    | Body exceeds the configured artifact limit.                                 |
| 416    | Native single-byte-range request invalid/unsupported.                       |
| 429    | Rate or queue/admission limit; inspect the code and Retry-After if present. |
| 503    | Dependency, storage-integrity or shared-capacity failure.                   |

```json
{
  "error": {
    "code": "not_entitled",
    "message": "Downloads and updates are unavailable for this license.",
    "requestId": "REQUEST_ID"
  }
}
```

Keep the request ID for support and use bounded retry for transient errors.
Inspect state before repeating an ambiguous publication or checkout. Do not
assume every mutation supports a caller-supplied idempotency header. Activation
retries use the stable installation ID; immutable version/target publication
conflicts rather than overwriting. Reverse proxies can return non-JSON failures.

Public marketing: `/`. Public docs: `/docs` and `/docs/`. Seller UI: `/seller`. Buyer UI: `/t/:tenant`. Tenant slugs are immutable. The server resolves them before business logic; ownership, scoped credentials and database constraints enforce isolation.

## Deployment modes

The licensing, customer, activation, release and updater APIs are shared by both
versions. Use your own `PUBLIC_ORIGIN`; a hosted seller uses their workspace
slug, while self-hosted standalone uses `primary`.

| Capability                                  | Hosted                                           | Self-hosted standalone                                                                 |
| ------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Seller access                               | Verified sellers and their workspace memberships | Only the configured `STANDALONE_OWNER_EMAIL`, assigned to `primary` after verification |
| Workspace creation                          | `POST /api/v1/platform/tenants`                  | Unavailable; use the existing `primary` workspace                                      |
| Stripe account                              | Connected seller account                         | Direct merchant account configured on the server                                       |
| Buyer webhook                               | `/api/v1/stripe/connect-webhook`                 | `/api/v1/stripe/merchant-webhook`                                                      |
| Platform billing webhook                    | `/api/v1/stripe/platform-webhook`                | Unavailable                                                                            |
| Connect and platform subscription endpoints | Available with the required seller session       | Unavailable                                                                            |
| Customer and software APIs                  | `/api/v1/tenants/YOUR_SLUG/...`                  | `/api/v1/tenants/primary/...`                                                          |

`uiMode: "hosted"` on a checkout request selects the Stripe-hosted checkout
interface. It is independent of `DEPLOYMENT_MODE=hosted`; both deployment modes
support Stripe-hosted Checkout and Elements. Browser success never confirms
payment. Server-controlled Stripe mappings, scoped credentials and webhook
confirmation apply to both versions. See [deployment](deployment.md) for the
mode-specific setup and database safety checks.

## Platform identity

Signed-in sellers receive their membership role on each workspace returned by
`GET /api/v1/platform/me`. Workspace invitations open the seller dashboard.
Sign in with the invited address and choose **Accept invitation** to join.
The dashboard sends the invitation token to `POST /api/v1/platform/invitations/accept`.

Prefix `/api/v1/platform`:

GET /info includes deploymentMode and applicationFeePercent. In standalone,
auth/request only issues links for STANDALONE_OWNER_EMAIL and silently ignores
other addresses; a verified owner receives primary membership. POST /tenants,
GET /stripe/callback and seller /stripe/connect, /platform/checkout and
/platform/portal are unavailable. Only /tenants/primary business routes are
served. Hosted mode retains the multitenant behavior below.

Standalone receives signed raw merchant events at
/api/v1/stripe/merchant-webhook using STRIPE_WEBHOOK_SECRET and rejects
connected-account scope. Hosted uses platform-webhook and connect-webhook;
these are unavailable in standalone, and merchant-webhook is unavailable in
hosted. Mode and signature checks precede event persistence. Test/live modes
cannot be mixed. No browser callback grants entitlement.

In hosted deployment mode, checkout uses the server's configured application_fee_percent for new
subscriptions in both Checkout interfaces; sellers cannot set a fee in request
JSON. Standalone uses direct merchant Stripe context and omits stripeAccount
from Elements configuration. Existing subscriptions are not updated.

| Method | Route            | Input / behavior                                                                      |
| ------ | ---------------- | ------------------------------------------------------------------------------------- |
| GET    | /info            | Public product facts and configured upload cap                                        |
| POST   | /auth/request    | `{email}`; generic response, same-origin, expiring link bound to requesting browser   |
| POST   | /auth/consume    | `{token}`; same-origin, single-use link and browser nonce; sets secure seller session |
| GET    | /me              | Seller identity, CSRF token and tenant memberships                                    |
| POST   | /auth/logout     | `{}`; removes session                                                                 |
| POST   | /tenants         | `{slug,name}`; owner-only, serialized creation and trial/cap checks                   |
| GET    | /stripe/callback | Stripe OAuth code/state; bound to owner/session and fixed return URI                  |

Authenticated browser mutations require an exact `Origin: PUBLIC_ORIGIN` and `X-CSRF-Token` from the appropriate `/me`. Sessions are HttpOnly, SameSite=Lax, Secure in production. Seller and buyer credentials are separate; buyer cookies are tenant-specific. Email tokens in fragments are removed before submission and require explicit confirmation.

## Tenant buyer / software API

For keyless activation, start a pairing with `POST /activations/pair/start`.
Show the returned `verificationUrl` and `userCode` to the buyer. Keep the
`deviceCode` in your app. The buyer signs in, enters the code under
**Connect a device or site**, reviews the request and approves a license or
denies the connection. Poll `POST /activations/pair/exchange` with the
device code and the PKCE verifier when a challenge was supplied. See the
[Node SDK example](../packages/sdk/README.md) for the full flow.

Prefix `/api/v1/tenants/:tenant`:

| Method   | Route                                            | Input / behavior                                                                                                                      |
| -------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| GET      | /catalog                                         | Tenant name, `allowPromotionCodes`, products, and unarchived plans with `id`, `name`, `site_allowance`, `unit_amount` (minor units), `currency`, and `billing_interval` (`month`, `year`, `lifetime`, or null for older plans). `offers` contains published bundles. |
| POST     | /checkout                                        | `{planId,email,uiMode?,regionalQuote?,promotionCode?,renewLicenseId?}`. `uiMode` is `hosted` or `elements`. The server resolves the price and account. Existing customers must sign in. |
| POST     | /bundle-offers/:id/checkout                      | `{revision,requestId,productIds,email,uiMode?}`. Starts fixed-price checkout for selected bundle products. |
| POST     | /activate                                        | `{key,installationId,siteUrl?,installationLabel?,product}`; stable installation ID, transactional allowance, retry returns same token |
| GET      | /activation                                      | Installation bearer token; current entitlement and billing status                                                                     |
| PATCH    | /activation/channel                              | Installation bearer token and `{channel,currentVersion?}` to save a release channel                                                    |
| POST     | /deactivate                                      | Installation bearer token, `{}`                                                                                                       |
| GET      | /updates/:product                                | Installation bearer; WordPress metadata or 204; stable credential-free package URL                                                    |
| POST     | /updates/report                                  | Installation bearer token and `{releaseId,status,fromVersion?,errorCode?}`. Use `succeeded` or `failed` for the install result. |
| GET      | /packages/:releaseId                             | Installation bearer; rechecks entitlement, token, product and withdrawal; verified ZIP bytes                                          |
| POST     | /auth/request                                    | `{email}`; same-origin, generic response and per-address suppression                                                                  |
| POST     | /auth/consume                                    | `{token}`; same-origin, expiring single-use login; tenant buyer cookie                                                                |
| POST     | /auth/logout                                     | `{}` and buyer CSRF                                                                                                                   |
| GET      | /me                                              | Own licenses, effective paid allowances, installations, releases and CSRF token                                                       |
| POST     | /licenses/:id/key                                | `{}` and buyer CSRF; replaces key and revokes previous installation tokens                                                            |
| POST     | /installations/:id/deactivate                    | `{}` and buyer CSRF; own installation only                                                                                            |
| GET      | /licenses/:id/releases/:releaseId/download       | Buyer session; authorized WordPress ZIP download                                                                                      |
| GET/HEAD | /licenses/:id/assets/:assetId/download           | Buyer session; own license and entitled native asset                                                                                  |
| GET/HEAD | /packages/:product/assets/:assetId/:filename     | Activation bearer; native asset, exact tenant/product/filename, rechecks entitlement                                                  |
| GET      | /updates/joomla/:product.xml                     | Activation bearer; native Joomla discovery XML                                                                                        |
| GET      | /updates/joomla/:product/releases/:releaseId.xml | Public immutable details metadata required by Joomla's unauthenticated native reload; no credentials or artifact bytes                |
| GET      | /updates/electron/:product/:target/:filename     | Activation bearer; Electron YAML; see channel names below                                                                             |
| GET      | /updates/tauri/:product/:target/:currentVersion  | Activation bearer; signed native JSON or 204                                                                                          |
| GET      | /updates/sparkle/:product/:target/appcast.xml    | Activation bearer; signed enclosure XML                                                                                               |
| GET      | /updates/jetbrains/:product/updatePlugins.xml    | Activation bearer; custom repository XML                                                                                              |
| GET      | /updates/generic/:product/:target                | Activation bearer; JSON assets, optional currentVersion query; 204 if no newer release                                                |
| POST     | /portal                                          | `{}` and buyer CSRF; connected Stripe Customer Portal                                                                                 |

Activation-status requests (`GET` and `HEAD /activation`) share an admission ceiling of 60
requests per minute per normalized source IP, before token lookup. Installations
behind the same IP share this status ceiling. Other installation-token routes
retain their separate per-installation route budgets and share a wider admission
ceiling of 1,000 requests per minute per IP. IPv6 addresses in the same `/64`
share an IP budget. Rate-limit responses use HTTP 429 and include `Retry-After`.

When a plan includes `regional`, its displayed amount and currency are regional.
Pass `regional.revision` as `regionalQuote` to purchase that offer. To use
the standard offer, show `regional.standardAmount` and `regional.standardCurrency`
and omit the quote. Only the standard offer accepts promotion codes. The
server resolves the country independently for each request. On
`409 regional_price_changed`, reload the catalog and ask the buyer to review
the new price. On `regional_address` or `regional_price_unavailable`, offer
the standard price explicitly. Never automatically retry at a higher amount.
The same fields work with the CLI and MCP `checkout-create` operation.

For a regional Elements response, use `regionalCountry` as the default
billing country. Mount `createBillingAddressElement()` alongside the Payment
Element and check the completed address matches the offer before confirmation.

Hosted checkout returns `{url}`. Elements returns `{uiMode:"elements",clientSecret,publishableKey,stripeAccount,returnUrl}`. Initialize the official Stripe.js loader with that publishable key and `stripeAccount`, then `initCheckoutElementsSdk({clientSecret,elementsOptions:{appearance:...}})`. Mount the Payment Element, load actions, display Stripe's canonical total and confirm through Stripe. Keep secrets only in memory. Neither a successful confirmation nor the return URL grants entitlement. Card details go directly to Stripe. See [Elements design](architecture.md#checkout-and-billing).

`promotionCode` accepts 1–64 ASCII letters, digits, underscores, or hyphens.
Enable `allowPromotionCodes` in Commerce settings before accepting codes.
Paid checkout requires a positive amount due after discounts. A code that
reduces the amount due to zero is rejected. Share a buyer link such as
`/t/:tenant?promo=CODE&plan=PLAN_ID&renew=LICENSE_ID`. Include `plan` to preselect
a plan and `renew` when the link targets a specific license.
For hosted lifetime purchases with an application fee, submit the code with
the checkout request. The fee is fixed when the session opens, so buyers
cannot enter another code on the payment page.

`renewLicenseId` is a UUID and requires the license holder's buyer session.
Select a plan for the same product and an eligible expired, canceled,
or complimentary license. A linked subscription must be `canceled` or
`incomplete_expired` at Stripe. Use the billing portal for unpaid invoices.
Revoked, suspended, and lifetime licenses are
ineligible. After payment is confirmed, reconciliation renews the license or
converts it from complimentary to paid while keeping its key and active
installations.

A seller's independent website can proxy guest checkout and render its own Elements form if it relays the issuing browser's HttpOnly checkout cookie, including on a provider error response. That claim allows retries only for its unpaid, unlicensed customer; it is not a buyer session. Existing customers must sign in through the hosted buyer flow or a complete same-origin session proxy. No general cross-domain authentication bridge is included. Customer-session cross-origin CORS is intentionally disabled. Never put tenant automation keys into browsers or plugin ZIPs. The server controls the return URL.

WordPress update metadata returns `{release_id,channel,name,slug,version,download_url,requires,requires_php,min_free,tested,sections:{changelog},sha256}`. Generic update feeds include `releaseId` and `channel`. Use the release ID from the offer when reporting the installation result.

For each release, Entitle counts the latest result from each installation. When five distinct installations have reported, Entitle pauses the rollout if at least half failed, even if the fifth installation succeeded. Subsequent failures trigger another check. A successful install alone won't pause a rollout that a seller has resumed.

Package URLs never expire merely because cached metadata is old. Download requests recheck the license, release availability and staged rollout for the installation. Pausing a release stops downloads from saved links too. Manual buyer downloads require a 100% rollout, and free signup downloads use fully rolled out mainline releases. Authenticate only the exact configured tenant package path, reject redirects, and verify SHA-256. Status must never gate installed plugin features.

Framework feeds and package URLs are stable and contain no token. Native downloads support GET/HEAD, `Accept-Ranges: bytes`, a single byte range (206), and invalid-range responses (416). A cached offer does not grant future entitlement. An uncached request verifies the complete stored artifact into a bounded private disk cache before returning any bytes, even for a range. Cache hits reuse verified files, including leased entries after TTL expiry when their identity still matches. Every request rechecks access and withdrawal; native S3 range reads are deferred. A busy response returns ordinary JSON without attachment/checksum/range headers. Response/download metrics count completed served transfers and actual response bytes, including partial responses, rather than installed copies. Storage-read counters reflect full verification reads, not every cache hit. Joomla's public details document contains only the product identity, immutable version/notes/checksum and protected package URL; discovery and all package downloads still require the activation bearer. Withdrawal removes the details document too.

Electron channels are `latest.yml`, `latest-mac.yml` for Darwin targets, `latest-linux.yml` for linux-x64 and `latest-linux-arm64.yml` for linux-arm64. No deltas or blockmaps are generated. JetBrains may append bounded `build`, `os` and `arch` query values. Credentials in queries are rejected. Tauri and Sparkle assets require seller-generated signatures; public keys belong in each app, private signing keys remain in its build system.

WordPress and Joomla use site activations. Electron, Tauri, Sparkle and JetBrains use devices. Generic products default to devices and can explicitly select sites with `frameworkConfig.activationKind`. Device requests omit `siteUrl`, persist a random installation ID and may submit a label. Retry for the same installation returns the existing activation token. API fields named `siteAllowance` continue to represent paid seats for either kind. `GET /me` returns each license's framework/configuration and target-specific release assets; installation records include the optional label. Catalog and seller overview include product framework/configuration, and seller release records include asset inventories.

Site normalization lowercases hostname, removes scheme/default ports, query/fragment and trailing path slashes; paths and nondefault ports remain distinct. URLs are metadata and never fetched. Changed URLs require deactivation before reactivation. Development suffix exemptions are explicit operator configuration and match exact hosts or dot-separated suffixes.

### Bundle checkout

Each published catalog offer includes `id`, `slug`, `name`, `description`,
`revision`, `unitAmount` in minor units, `currency`, `mode`, `count`,
eligible `products`, and resolved `groups`. Groups list `productIds` and
inclusive `min` and `max` counts. Include the exact distinct product IDs
being purchased for both `choose` and `all` offers. Bundle checkout also
accepts an optional `affiliateCode` (workspace-wide or scoped to one of the
selected products) and attributes settled payments and dispute/refund updates
to that affiliate.

Send the displayed offer revision and a buyer-generated UUID for `requestId`.
Retry an uncertain request or `409 bundle_checkout_pending` with the same ID
and inputs, even if the buyer has closed the payment form. After
`bundle_checkout_expired`, start a new attempt with a fresh ID. After
`bundle_checkout_complete`, check the buyer's licenses and use a fresh ID
only for a separate purchase. A stale offer requires refreshing its rules
and reviewing the selection again. The response follows the ordinary hosted or Elements
checkout format. After payment, each product receives a separate lifetime license.

## Tenant seller API

Prefix `/api/v1/tenants/:tenant/seller`. Interactive owners use seller sessions + CSRF. Automation uses scoped, expiring `Authorization: Bearer DE-TK-...`; keys are tenant-bound and returned once. Use the scope listed for each route. Key management, Connect and platform billing require an interactive owner.

| Method | Route                       | Scope / behavior                                                                                              |
| ------ | --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| GET    | /overview                   | read; tenant, products/plans, safe licenses/releases and measured metrics                                     |
| GET    | /licenses                   | `read`. Filtered, cursor-paginated licenses with active installation counts. |
| GET    | /licenses/:id               | read; one tenant license and safe installation records, `limit` 1–500 (default 100), optional `after` cursor; returns `nextCursor` |
| GET    | /licenses/export            | `data:export`. Filtered CSV or JSON without license keys or activation tokens. |
| PATCH  | /licenses/:id               | `licenses:write`. Update an internal note or change a complimentary license's expiration or seat allowance. |
| GET    | /analytics                  | `read`. Recurring revenue by currency, retention counts, and per-product license and installation metrics. |
| GET    | /prices                     | `read`. Active merchant prices with `interval` of `month`, `year`, or `lifetime`. Local fixtures are labeled. |
| GET    | /promotions                 | `read`. Active Stripe promotion codes for the workspace. |
| POST   | /products                   | `catalog:write`. Send `{slug,name,createOnly?,framework?,frameworkConfig?,pluginBasename?,plans:[{name,siteAllowance,priceId}]}`. An existing slug updates the name and adds plans. Set `createOnly: true` to reject an existing slug with `409 product_exists`. |
| POST   | /plans/:id/archive          | catalog:write; `{archived:boolean}`; archived plans leave the catalog and refuse new checkout (`409 plan_archived`); existing licenses are unchanged |
| GET    | /bundle-offers              | `read`. List offers and collections for the workspace. |
| POST   | /bundle-offers              | `catalog:write`. Create or revise a bundle offer. |
| POST   | /bundle-collections         | `catalog:write`. Create or revise an eligible product collection. |
| GET    | /releases/adoption          | `read`. Installation counts by channel and version, plus per-release outcomes and failure rates. Optionally filter by `productId`. |
| POST   | /releases/:product/:version | releases:write; WordPress raw ZIP and base64url JSON `X-Release-Metadata`                                     |
| POST   | /assets/:product/:version   | releases:write; native raw bytes and base64url JSON `X-Release-Metadata`                                      |
| POST   | /releases/:id/withdraw      | releases:write; `{}`; retains private artifact                                                                |
| POST   | /licenses/:id/revoke        | licenses:write; `{revoked:boolean}`; does not clear refund/dispute restrictions                               |
| POST   | /licenses/:id/installations/:installationId/deactivate | licenses:write; `{}`; frees the seat and invalidates that installation's token for support cases |
| GET    | /keys                       | Interactive owner; prefix, scopes, expiry/last-used; no raw key/hash                                          |
| POST   | /keys                       | Interactive owner; `{name,scopes?,expiresInDays?}`; defaults read+releases:write,90 days,max365               |
| POST   | /keys/:id/revoke            | Interactive owner; `{}`                                                                                       |
| POST   | /stripe/connect             | Interactive owner; `{}`; Standard OAuth URL                                                                   |
| POST   | /platform/checkout          | Interactive owner; `{tier?:"starter"\|"pro"}`; separate SaaS subscription, defaults Starter                   |
| POST   | /platform/portal            | Interactive owner; `{}`                                                                                       |
| POST   | /reconcile                  | `billing:reconcile`. Send `{subscriptionId}` for one subscription or `{}` to discover subscriptions and recheck known lifetime and bundle purchases. Neither action creates a charge. |
| GET    | /jobs                       | read; safe states/attempts/errors, no payloads                                                                |
| POST   | /jobs/run                   | billing:reconcile; `{}`; bounded tenant work only                                                             |
| POST   | /jobs/:table/:id/retry      | billing:reconcile; `{}`; failed work/emails in this tenant only                                               |
| POST   | /jobs/:table/retry-failed   | billing:reconcile; `{limit?:1..500}`; defaults to 100 failed work/emails in this tenant                       |
| POST   | /local/purchase             | licenses:write; `{planId,email,subscriptionId?}`; development fixtures only                                   |

Framework values: `wordpress` (default), `joomla`, `electron`, `tauri`, `sparkle`, `jetbrains`, `generic`. Configuration defaults to `{}` except Joomla and JetBrains, which need identity/compatibility fields. Joomla: `{extensionType,element,joomlaMajor,folder?,client?}`; plugins require folder, modules/templates/libraries/packages require client (`site` or `administrator`). JetBrains: `{pluginId,sinceBuild,untilBuild?}`. Generic: `{activationKind?:"site"|"device"}`. Other frameworks accept an empty configuration only. Once a product has a license or release its framework/configuration cannot change. `pluginBasename` applies only to WordPress.

Native asset upload uses `Content-Type: application/octet-stream`, required `Content-Length`, and metadata `{target,filename,changelog,signature?,minSystemVersion?}` in base64url JSON `X-Release-Metadata`. Native changelog is at most 6,000 characters. The default native cap is 100 MiB, hard ceiling 2 GiB, separate from WordPress. Bodies spool to private files and reserve two disk copies through publication/readback. Receive deadlines bound inactivity and total duration. The encoded header is capped at 12,288 bytes. Version is strict SemVer. Target/extension, archive content and product identity are validated for the framework. Filenames are safe display names, never storage paths. Publishing stores and verifies immutable bytes before committing an asset; duplicate targets fail and another target can join the same version only with identical release notes. Parent release size is the sum of its assets. All targets share withdrawal and count against quota. See [platform support](platform-support.md) for target names, formats and validation boundaries. New CLI examples live under `examples/generic/`.

WordPress release metadata: `{changelog,minWp?,minPhp?,minFree?,tested?}`. Defaults 6.0/8.0/0.0.0/0.0.0 respectively. Authentication precedes parsing. Default WordPress cap 25 MiB, hard ceiling 100 MiB. Changelog schema permits 30,000 characters, but the entire encoded metadata header must fit 12,288 bytes. Publication verifies paths, CRC, expansion/entries, plugin identity/version, SHA-256 and private storage before committing metadata. Withdrawn objects remain stored and count against quota.

Map an active monthly, annual, or one-time Stripe price by `priceId`. A one-time
price with a positive amount produces `interval: "lifetime"` in the price picker
and `billing_interval: "lifetime"` in the catalog. Checkout collects one payment
for a lifetime license. Full refunds can revoke access, and disputes can suspend
it. Catalog setup preserves price-to-product and allowance mappings. Add a new
Stripe price to change seats. Future paid grants take effect at their paid
period start, and overlapping grants retain the larger allowance.

### Bundle offers and collections

To save an offer, send `slug`, `name`, `description`, `status` (`draft`,
`published`, or `archived`), `stripePriceId`, and `rules`. For an update
send the returned `id` and `expectedRevision`. The response contains `offer`.

`rules` contains:

- `mode` of `choose` with `pickCount`, or `all` for a fixed pack.
- `productIds`, `collectionIds`, and `excludedProductIds`. The eligible pool
  combines direct and collection members, then removes excluded product IDs.
- `siteAllowance` and `productAllowances` entries of `{productId,siteAllowance}`.
- `groups` entries of `{name,min,max,productIds,collectionIds}`. Effective
  group memberships may not overlap.

Save a collection with `name` and `productIds`, and pass `id` and
`expectedRevision` for updates. The response contains `collection`.
Edits that invalidate a published offer are refused. An offer supports up to
250 eligible products and 50 selected products per checkout.

### License management and analytics

`GET /licenses` accepts optional `productId`, `provenance` (`paid` or
`complimentary`), `status` (`active`, `expiring`, `pending`, `expired`, `canceled`, `revoked`,
`suspended`, or `lifetime`), `expiringWithinDays` (1–90), and `q` (up to 200
characters). Pending licenses have no access end date yet. Search matches
customer email, product and plan names, license ID, billing status, license
type, and internal notes. Set `limit` from 1 to 500 and pass `nextCursor` as `after` to fetch
the next page. `GET /licenses/export` accepts the same filters and a `format` of
`csv` or `json`. An interactive seller session or a key with `data:export` can
download the export.

Seller license records report `revoked` for either a manual revocation
(`manual_revoked`) or a refund (`refund_revoked`). Restoring a license only
clears the manual revocation.

`PATCH /licenses/:id` requires at least one of `internalNote` (up to 2,000
characters, or `null` to clear), `expiresAt` (positive Unix milliseconds), or
`siteAllowance` (1–100,000). Paid licenses accept note changes. Send expiration
and seat changes for complimentary licenses.

`GET /analytics` reports monthly and annual recurring revenue in minor units by
currency for active and trialing auto-renewing subscriptions. It also reports
canceled licenses pending expiry, expired and soon-expiring licenses, lifetime
and active complimentary licenses, and per-product installation and seat counts.
When a subscription is set to end after its current period, the license has
`billing_status: "canceling"`. The canceled filter includes these licenses.
Paid access continues through the end of the period.

### Complimentary issuance

`POST /api/v1/tenants/:tenant/seller/licenses/complimentary` requires the workspace
owner's browser session with Origin/CSRF, or a workspace key with `licenses:write`.

```json
{
  "email": "pilot@example.com",
  "productId": "PRODUCT_ID",
  "siteAllowance": 2,
  "expiresAt": 1893456000000,
  "note": "Invited pilot",
  "requestId": "bc2ac459-fd7b-4f49-a6f6-f52b57c35c0b",
  "confirm": true
}
```

`expiresAt` is a future Unix millisecond timestamp, `siteAllowance` is 1–100000,
and the optional internal `note` is at most 2000 characters. The product must
belong to this workspace; it needs no paid plan or Stripe price. The response is
`{id,customerId,emailQueued:true}`. No raw key is returned. The existing encrypted
license-key outbox delivers it to the normalized customer email.

Keep the same UUID and identical details when retrying an uncertain submission.
The transaction reuses its committed result without issuing another key or
email, including after expiry or key replacement. Different details with the
same UUID return `409 idempotency_conflict`. A new intended license needs a new
UUID. The email queue uses the existing at-least-once SMTP transport and stable
message ID; a lost SMTP acknowledgement may still cause provider redelivery.

Seller overview and buyer `/me` license records include `provenance` (`paid` or
`complimentary`) and `expires_at` (milliseconds or null). Internal notes appear
only in authorized seller data. Complimentary rows have no plan, subscription,
invoice or paid grant and retain `paid_through:0`; activation/status `paidThrough`
continues to mean the access deadline for client compatibility. Expiration uses
the same activation, seat, private package and update checks as paid entitlement.
Existing revocation/restoration and buyer key replacement apply normally.

`billingAvailable` describes provider configuration in seller overview and paid
availability in buyer catalog/account responses. Without primary Stripe
configuration, paid checkout, price validation, portal and reconciliation return
`503 billing_unavailable`; webhook and billing workers cannot apply provider
state. Configure and verify Stripe before enabling paid operations. Complimentary
issuance never charges or enrolls the customer, including after Stripe is added.

## Platform operations and webhooks

`/api/v1/operator` requires the independent platform operator token: GET `/tenants`, POST `/tenants/:id/status` (`suspended`, `exempt`, `maxProducts`, `maxStorageBytes`), POST `/tenants/:id/owner` (`email`, verified seller), POST `/tenants/:id/reconcile`, GET `/jobs`, POST `/jobs/run`, POST `/jobs/:table/:id/retry` (platform_work/platform_emails). Local fixture configuration is POST `/local/tenants/:id` (`connected?`, `paidDays?`, at least one).

Tenant and operator job runs share background billing admission. A tenant run
processes only its own work and can leave billing pending for a later fair turn.
Long provider scans checkpoint their progress; budget pauses do not consume
failure retries or mark an event processed. Complete canonical evidence is
required before grants or quota change. API-only roles refuse job execution.

`POST /api/v1/stripe/platform-webhook` verifies the raw body with the platform signing secret and rejects connected events. `POST /api/v1/stripe/connect-webhook` uses the separate Connect secret, requires account+configured mode, and resolves the immutable account mapping. Events and work commit before acknowledgment. Duplicate and reordered events reconcile canonical state. Provider failures retry without erasing purchased grants.

After signature verification, Connect events from the other Stripe mode return `200 {ok:true,ignored:true}` without being persisted. Operator bulk recovery is `POST /api/v1/operator/jobs/:table/retry-failed` for platform_work/platform_emails, with the same optional limit. Explicit individual or bulk retry starts a new 72-hour retry window without discarding the retained payload.

`GET /api/v1/health` is process liveness. `GET /api/v1/ready` checks database, S3 bucket access and private working-directory access. Both return generic failures without credentials.

Platform delinquency blocks new capacity and purchases after grace, while existing buyers retain paid downloads, activation/recovery and billing reconciliation. Explicit abuse suspension blocks tenant business service; platform billing/key recovery and operator routes remain available. Neither state remotely disables installed software.

Checkout creation reserves no purchase authority. First paid-license issuance
rechecks the current workspace and sandbox parent. Suspension or hosted capacity
expiry leaves the encrypted provider event unprocessed and its job pending until
authority returns; these holds consume no failure retries and have no 72-hour
expiry. Existing subscriptions still reconcile renewals, refunds and disputes.
The hold does not cancel or refund a provider payment; unresolved payments need
merchant recovery or refund.

## Account security and sensitive actions

Seller account routes use `/api/v1/platform/account` with an interactive seller
session. Authenticated mutations require the normal same-origin Origin and CSRF
headers. `GET /sessions` lists only the current seller's sessions. POST
`/sessions/revoke` accepts `{id}`; `/sessions/revoke-others` and
`/sessions/revoke-all` accept `{}`. Revoking the current session requires signing
in again.

Privileged actions need a WebAuthn approval. POST `/reauth/options` with
`{action:"account.privileged",purpose,path}` returns `{challengeId,options}`;
complete the assertion and POST `/reauth/verify` with `{challengeId,response}` to
receive `{verification}`. Send it in `X-Account-Verification` when
creating/revoking API keys (`api_keys`), publishing releases from the browser
(`release_publish`), or permanently removing an empty workspace
(`workspace_remove`). `path` is the exact API path of that request. The server's
`PRIVILEGED_AUTH_POLICY` decides which credentials qualify. An ineligible
credential returns `403 hardware_required` under `hardware` or
`403 passkey_required` under `passkey`. GET `/security` reports
`privilegedPolicy` and `privilegedReady`.

POST `/verification/request` accepts `{purpose}` and emails a browser-bound,
expiring token. POST `/verification/consume` accepts `{purpose,token}` and returns
`{verification,expiresIn}`. Use it for ordinary actions: creating a workspace
export (`tenant_transfer`), replacing recovery codes (`recovery_codes`), and
enrolling a first credential (`security_enroll`). Either kind of proof lasts five
minutes and can be used once for its purpose and session. CI publication remains
authenticated by a scoped API key or a trusted OIDC publisher. A failed action
requires a new proof. Never save proofs in browser storage or URLs.

Hosted workspace lifecycle routes use `/api/v1/platform/tenants/:id`, where `id`
is the workspace UUID from `/platform/me`. All require an interactive owner
session; API keys cannot manage workspace lifecycle. POST `/archive` and
`/restore` accept `{}` and return `{tenant}`. GET `/removal` returns
`{removable,blockers}`. POST `/remove` accepts `{slug}` and consumes a fresh
`workspace_remove` WebAuthn approval from `X-Account-Verification`; it rechecks retained
history under a database lock and returns `{ok:true}` only after removal.
Archiving changes visibility, preserving membership and business access.
`/platform/me` includes `archived_at`, `parent_archived_at` and
`sandbox_parent_slug`; a sandbox is hidden when either archive timestamp is set.
Removal refuses the primary workspace and workspaces with history or a linked
sandbox. Security audit records survive empty-workspace removal.

POST `/recovery-codes` accepts `{verification}` for purpose `recovery_codes` and
returns replacement one-use recovery codes once. Store them offline. Signed-out
recovery calls `/recovery/start` first, then `/recovery/consume` with `{email,code}`
in that same browser. Email changes call `/email-change/request` with `{email}`,
then `/email-change/confirm` with `{id,currentToken,newToken}`. Both mailboxes must
approve in the requesting session. Standalone email changes remain an operator
configuration procedure.

## Sandbox, commerce and operations

All paths below are relative to `/api/v1/tenants/:tenant/seller`.

| Method    | Path                              | Behavior                                                                                     |
| --------- | --------------------------------- | -------------------------------------------------------------------------------------------- |
| GET       | `/features`                       | Current core and Pro capabilities; exemptions never grant hosted Pro                         |
| GET       | `/sandbox`                        | Server-confirmed environment and Stripe-test availability                                    |
| POST      | `/sandbox`                        | `{mode:'fixture'\|'stripe'}`; one isolated child workspace, immutable mode |
| POST      | `/sandbox/purchase`               | `{planId}`; fixture child only, delivery to the verified seller's email                      |
| GET / PUT | `/commerce/settings`              | `automaticTax`, `collectTaxId`, `collectBillingAddress`, `allowPromotionCodes` and `regionalPricing`. Omitted promotion and regional settings are preserved on PUT. |
| PUT       | `/commerce/products/:id/tax-code` | `{taxCode:null\|'txcd_########'}` on the seller's Stripe product         |
| GET       | `/operations`                     | Basic queue, storage, byte/read counters, persisted alerts and settings                      |
| GET       | `/operations/activity?days=30`     | Core reporting; 1-365 UTC calendar days of job cohorts and the latest 50 email job results, scoped to the workspace |
| PUT       | `/operations/settings`            | Bounded threshold, cooldown and lifecycle-notice settings                                    |
| GET       | `/operations/reports?days=30`     | Hosted Pro or standalone; daily served-response and byte/read aggregates                     |
| GET       | `/webhooks`                       | Hosted Pro or standalone; endpoints and safe delivery states                                 |
| POST      | `/webhooks`                       | `{url,events}` with up to nine [event types](webhooks.md#events-and-payload), including `license.canceled` and `license.expired`. Returns a signing secret once. |
| POST      | `/webhooks/:id/rotate`            | `{}`; returns replacement secret once, preserves undelivered events under the new generation |
| DELETE    | `/webhooks/:id`                   | Disables endpoint and cancels queued deliveries                                              |
| POST      | `/webhook-deliveries/:id/retry`   | `{}`; retries a failed delivery using its 64-character hashed ID                             |
| POST      | `/platform/checkout`              | `{tier?:'starter'\|'pro'}`; optional tier defaults to `starter`; server-selected platform price                  |

The owner can update `regionalPricing` with the tax settings, including via
`commerce-settings-update` in the CLI and MCP. Send the complete policy when
changing it. This example uses an illustrative fixed exchange rate.

```json
{
  "enabled": true,
  "maxDiscount": 60,
  "minimums": { "usd": 500 },
  "countries": { "IN": { "base": "usd", "currency": "inr", "rate": 87 }, "BR": { "discount": 40 } },
  "products": {}
}
```

Minimums use integer minor units. Product UUIDs map to maximum discount
percentages. Discounts are whole numbers from 0 to 90. Country overrides
accept a discount, a complete fixed conversion (up to six decimal places),
or both. `regionalRouting` reports whether country detection is configured.
For an enabled local policy it stays false until a usable database is loaded.
GET also includes
`regions` for reconciled payment counts, paid and refunded minor units and
review counts by country and currency. `reviewPayments` includes up to 25 flagged Stripe invoice or PaymentIntent IDs. See [regional pricing](seller-guide.md#offer-regional-pricing).

Operations mutations accept `operations:write` API keys and reads use `read`. That scope can create and rotate endpoint signing secrets, which are returned once; grant it only to trusted automation.
Commerce and sandbox management require interactive owner sessions. A sandbox
has a distinct tenant, buyer URL, customers, licenses, activation tokens and
artifact namespace. Its capacity and Pro entitlement follow the live parent;
the test workspace does not consume another live-workspace slot. Fixture
purchases do not charge money and cannot target an arbitrary customer email.
Stripe test mode requires a separate complete operator-configured test key set.
Only signed test events enter mapped Stripe-test sandboxes.

Automatic tax is opt-in. The merchant must activate Stripe Tax and configure its
registrations. Tax codes and all checkout settings are validated against that
merchant's account. The service is not a merchant of record or a substitute for
accounting/tax advice. Hosted Checkout and Elements use the same server mappings.

## Customer notices and privacy

Relative to `/api/v1/tenants/:tenant`, authenticated buyers can GET `/notifications`
and POST `/notifications/:id/dismiss` with `{}`. A foreign notice is never changed;
the response does not disclose whether it exists. GET `/account/export` returns
an allowlisted JSON export of the current customer, including bundle orders and
their selected products. POST `/account/closure`
records an idempotent closure request; GET returns its status, blockers and
retention plan. These requests never cancel subscriptions, revoke paid rights,
or disable installed software. Completion is an operator maintenance procedure
after explicit financial reconciliation and retention review. Minimal financial
and security receipts remain retained. See the operator guide before erasure.

Encrypted publisher transfers are core, not Pro. See [portability](portability.md)
for `POST /exports` creation, `GET /exports` recovery metadata, ciphertext downloads,
`DELETE /exports/:id` cleanup, expiration and fresh standalone import. Recovery metadata
contains only the authenticated workspace's export IDs, statuses, expiry times and blob IDs. Interactive workspace transfers require the `owner` role; cookie-authenticated ciphertext GETs require `X-CSRF-Token` without an Origin header, and mutations retain both Origin and CSRF checks. Scoped `data:export` API keys authorize transfers only when the workspace has no offline signing key; workspaces with an offline signing key require an interactive owner session with fresh `tenant_transfer` proof.

Completed customer closures retain minimal, mode-scoped attribution receipts.
Matching late provider events are stored without their full payload and do not
create reconciliation jobs or restore customer identity. Missing canonical
customer attribution is retryable. Operator `closure-inspect` and blocked approval
list the exact record IDs by table needed for reviewed reconciliation; neither
returns decrypted provider payloads. See [operator maintenance](operator-maintenance.md).

### Public free-license signup

Operators opt products into automated email signup with `FREE_LICENSE_OFFERS`
(default `[]`). Offers use exact HTTPS origins and server-owned terms:

```json
[{"tenant":"YOUR-SLUG","product":"remote-content-shortcode-pro","campaign":"feedback-2026","siteAllowance":1,"expiresAt":"2027-02-01T00:00:00.000Z","origins":["https://remote-content-shortcode.doublesharp.com"],"dailyLimit":50}]
```

Only one offer is allowed for each tenant/product. The product must be WordPress
and have a published, non-withdrawn private release. For a rolling grant such as Validated Field Pro, replace `expiresAt` with
`durationDays: 90` and set `siteAllowance: 2`. Each new signup receives 90 days
from issuance; repeat requests retain the original expiry. Choose exactly one
of `expiresAt` and `durationDays` (1–365 days). Keep campaign allowance and
expiry/duration unchanged after issuance. Use a new campaign for an intentional new grant.
The publisher's capacity/suspension rules apply; Stripe is not required.

All routes below are under
`/api/v1/tenants/:tenant/free-license/:product`. They require an allowed `Origin`
and return `Cache-Control: no-store`. Only these routes allow cross-origin
requests; no cookies, buyer session, seller key or credentialed CORS is used.

- `GET /`: public allowance, expiry or duration and installation `licensingApi` address.
- `POST /` with `{email,consent:true}`: automatically creates a complimentary
  license and queues the normal encrypted key email; returns `202 {accepted:true}`.
  It never returns the key or customer/license identity. Normalized email plus
  campaign deduplicates concurrent retries across processes, without reissuing
  mail, extending expiry or restoring revoked/replaced keys.
- `POST /unlock` with `{key}`: validates tenant, product and current entitlement
  and returns `{token,version,expiresAt,licensingApi}`. The encrypted ticket
  expires in five minutes and is bound to the license, current key hash and
  release. No installation seat is consumed.
- `POST /download` with `{token}`: returns private ZIP bytes after rechecking
  entitlement, key replacement, ticket expiry and release publication/withdrawal.
  Keep the ticket in memory and out of URLs or browser storage.

New requests stop after the offer expires. Existing entitled keys may still
unlock/download while the offer remains configured. Per-IP request limits and
an atomic UTC daily issuance limit bound signup volume. Duplicate requests do
not consume another issuance; SMTP delivery remains an outbox operation. The
normal activation/update endpoints accept the emailed key unchanged.

## OIDC publishing and strong reauthentication

See [OIDC publishing](oidc-publishing.md#http-cli-and-mcp) for trusted-publisher,
passkey/security-key enrollment, reauthentication and CI token exchange routes.

See [capability-specific authentication and recovery](authentication-policy.md) for hardware approvals, restricted recovery operations and local operator recovery.
