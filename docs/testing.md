# Integration fixtures and release checks

Use the pinned [Node](../.node-version) and [pnpm](../package.json) versions.
Run `pnpm coverage` with separate `COVERAGE_DIR` and `COVERAGE_TMP_DIR` directories on Scratch.

## Real integration fixtures

Start only the fixtures you need. All published fixture ports are loopback-only;
use disposable credentials and databases.

```sh
docker compose -p entitle-test -f deploy/compose.test.yaml up -d postgres mysql mail
node scripts/local-s3.ts up
```

The S3 helper writes a private `integration.env`. Load it with Node to enable the
real private-storage checks. After MySQL starts, read its public key from the
fixture volume so the driver can authenticate on a fresh database. Tests create
randomly named child databases. The database user needs CREATE/DROP DATABASE.
Use disposable databases only.

```sh
mysql_key=$(node -p "encodeURIComponent(require('node:fs').readFileSync(process.argv[1], 'utf8'))" "${SCRATCH_ROOT:-/Volumes/Scratch/entitle}/data/mysql/public_key.pem")
TEST_POSTGRES_DATABASE_URL=postgresql://postgres:entitle-test@127.0.0.1:55432/entitle \
TEST_MYSQL_DATABASE_URL="mysql://root:entitle-test@127.0.0.1:53306/entitle?serverPublicKey=$mysql_key" \
  node --env-file=/Volumes/Scratch/entitle/data/local-s3/integration.env \
  scripts/coverage.ts
```

`TEST_SAAS_DATABASE_URL` selects PostgreSQL or MySQL for suites using the shared
isolated-database helper. For example, set it to each disposable parent URL
in turn and run the license, payment, privacy, and download checks.

```sh
node --test --test-concurrency=1 tests/license-management.test.ts \
  tests/framework-publication.test.ts tests/review-billing.test.ts \
  tests/billing-privacy.test.ts tests/bundle-payments.test.ts
```

Run the affected suites against each engine when changing schema, locking,
or transactional behavior. Keep ordinary `DATABASE_URL` unset
for a test run unless a specific fixture documents otherwise.

`TEST_REDIS_URL` enables the real optional Redis tests. Supply an isolated local
Redis service. PHP must be on PATH for PHP fixtures; `JAVA_TEST_HOME` selects a
JDK when the template test cannot discover one. Check the test's own prerequisite
and skip messages before claiming it ran.

Stripe SDK tests use controlled local HTTP/provider fixtures. SMTP delivery to
Mailpit and S3 delivery to a local engine test real protocols, but do not establish
the behavior of an external provider account. Qualify actual Stripe test-mode
Checkout, Elements, Portal, refunds, disputes and connected accounts separately.

For the local StripeDouble integration, install Python 3.15.2 and make the
[`0xdoublesharp/stripe-double`](https://github.com/0xdoublesharp/stripe-double)
checkout available next to this repository, or set
`STRIPE_DOUBLE_APP` to its absolute path. Run `pnpm test:stripe-double` with a private
`STRIPE_DOUBLE_WORK_ROOT` on Scratch. Stripe.js needs a real Stripe test
account for Elements. The simulator cannot supply usable client secrets.

## Release checks

1. Record the exact source revision, tool versions and enabled fixtures. Run
   strict typing, lint, relevant regressions and the full coverage gate. Exercise
   migrations and core licensing transactions against SQLite, PostgreSQL and MySQL.
2. Build the real [Dockerfile](../Dockerfile). Verify nonroot startup, readiness,
   configured-port healthcheck, persistent database/work storage and authenticated
   downloads. Verify the image's source archive matches the source snapshot.
3. Run real seller and buyer browser workflows against built assets: email sign-in,
   first workspace, product/plan setup, publication, paid access, installation
   management, key replacement, exports and error recovery. Check CSRF, ownership
   denial, pending actions and one-time secrets as well as happy paths.
4. Inspect desktop, phone and tablet layouts with real viewport measurements.
   Check keyboard focus, disclosures, table readability, error recovery and document
   overflow. Preserve screenshots and a reproducible runner outside the repository.
5. Exercise WordPress's normal update screen, WP-CLI and automatic updates using
   [its local procedure](wordpress.md#local-verification). For each native adapter,
   use the actual installer/updater on supported operating systems. A template
   typecheck or feed fixture does not substitute for installation/signature checks.
6. Perform an isolated [backup/restore drill](backup.md) and, when affected, an
   encrypted publisher transfer with paid rights and closure-state checks.
7. Record what was exercised, skipped or unavailable. Live provider accounts,
   external mail, large real-network transfers, signed desktop installs and actual
   production operation require their own evidence. Review acceptance applies to
   the source snapshot reviewed, not later edits.

## OIDC security checks

The OIDC schema suite also accepts `TEST_OIDC_POSTGRES_DATABASE_URL` and
`TEST_OIDC_MYSQL_DATABASE_URL` for isolated cross-engine migration checks during
coverage runs. To run the complete OIDC publishing and strong reauthentication
suites on either engine, set `TEST_SAAS_DATABASE_URL` and run
`node --test --test-concurrency=1 tests/oidc-publishing.test.ts tests/strong-auth.test.ts tests/auth-policy.test.ts`.

Set `ENTITLE_TEST_SERVER_DIR` to the built `server/` directory to run
`tests/oidc-client.test.ts` against the compiled HTTP, CLI and MCP entrypoints.
