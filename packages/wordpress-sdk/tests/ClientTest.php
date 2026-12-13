<?php

declare(strict_types=1);

require_once __DIR__ . '/../src/ApiException.php';
require_once __DIR__ . '/../src/Client.php';
require_once __DIR__ . '/../src/Updater.php';
require_once __DIR__ . '/../src/AdminSettings.php';

use Doublesharp\Entitle\AdminSettings;
use Doublesharp\Entitle\ApiException;
use Doublesharp\Entitle\Client;
use Doublesharp\Entitle\Updater;

$passed = 0;
$failed = 0;

function assertTrue(bool $condition, string $message): void
{
    global $passed, $failed;
    if ($condition) {
        $passed++;
        return;
    }
    $failed++;
    fwrite(STDERR, "FAIL: {$message}\n");
}

function assertSame(mixed $expected, mixed $actual, string $message): void
{
    assertTrue(
        $expected === $actual,
        $message . ' (expected ' . var_export($expected, true) . ', got ' . var_export($actual, true) . ')'
    );
}

function base64UrlEncode(string $bytes): string
{
    return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
}

function rawPublicKeyToSpkiPem(string $rawPublicKey): string
{
    $spkiPrefix = "\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00";
    $der = $spkiPrefix . $rawPublicKey;
    return "-----BEGIN PUBLIC KEY-----\n"
        . chunk_split(base64_encode($der), 64, "\n")
        . "-----END PUBLIC KEY-----\n";
}

function signProof(array $payload, string $secretKey, bool $signEncoded = true): string
{
    $json = json_encode($payload, JSON_THROW_ON_ERROR);
    $payloadB64 = base64UrlEncode($json);
    $message = $signEncoded ? $payloadB64 : $json;
    $sig = sodium_crypto_sign_detached($message, $secretKey);
    return $payloadB64 . '.' . base64UrlEncode($sig);
}

// 1. Ed25519 offline proof verification (SPKI PEM and raw 32-byte key) + tamper rejection
$kp = sodium_crypto_sign_keypair();
$secretKey = sodium_crypto_sign_secretkey($kp);
$rawPublicKey = sodium_crypto_sign_publickey($kp);
$pemPublicKey = rawPublicKeyToSpkiPem($rawPublicKey);

$otherKp = sodium_crypto_sign_keypair();
$otherPemKey = rawPublicKeyToSpkiPem(sodium_crypto_sign_publickey($otherKp));

$futureMs = (int) round(microtime(true) * 1000) + 60_000;
$payload = [
    'v' => 1,
    'tenant' => 'acme',
    'product' => 'acme-pro',
    'licenseId' => 'lic-wp-1',
    'entitled' => true,
    'features' => [
        'pro' => true,
        'maxSites' => 10,
        'tier' => 'agency',
        'disabledFlag' => false,
    ],
    'exp' => $futureMs,
];

$proofB64 = signProof($payload, $secretKey, true);
$proofRaw = signProof($payload, $secretKey, false);

$verifiedPem = Client::verifyOfflineProof($proofB64, $pemPublicKey);
assertTrue(is_array($verifiedPem), 'SPKI PEM verifies base64url-signed Ed25519 proof');
assertSame('lic-wp-1', $verifiedPem['licenseId'] ?? null, 'Verified payload carries licenseId');
assertSame(10, $verifiedPem['features']['maxSites'] ?? null, 'Verified payload carries features');

$verifiedRawKey = Client::verifyOfflineProof($proofRaw, $rawPublicKey);
assertTrue(is_array($verifiedRawKey), 'Raw 32-byte key verifies raw-JSON-signed Ed25519 proof');
assertSame('agency', $verifiedRawKey['features']['tier'] ?? null, 'Raw key verified payload carries tier');

// Tampered payload must be rejected
[$payloadPart, $sigPart] = explode('.', $proofB64);
$tamperedPayload = base64UrlEncode(json_encode(array_merge($payload, ['features' => ['pro' => true, 'maxSites' => 9999]]), JSON_THROW_ON_ERROR));
assertSame(null, Client::verifyOfflineProof($tamperedPayload . '.' . $sigPart, $pemPublicKey), 'Tampered payload is rejected');

// Tampered signature must be rejected
$tamperedSig = ($sigPart[0] === 'A' ? 'B' : 'A') . substr($sigPart, 1);
assertSame(null, Client::verifyOfflineProof($payloadPart . '.' . $tamperedSig, $pemPublicKey), 'Tampered signature is rejected');

// Wrong key must be rejected
assertSame(null, Client::verifyOfflineProof($proofB64, $otherPemKey), 'Wrong Ed25519 key is rejected');

// Malformed and expired proofs must be rejected
assertSame(null, Client::verifyOfflineProof('malformed-token', $pemPublicKey), 'Malformed proof is rejected');
$expiredProof = signProof(array_merge($payload, ['exp' => $futureMs - 120_000]), $secretKey);
assertSame(null, Client::verifyOfflineProof($expiredProof, $pemPublicKey), 'Expired proof is rejected');

// 2. PKCE generation
$pkce1 = Client::createPkcePair();
$pkce2 = Client::createPkcePair();
assertTrue(preg_match('/^[A-Za-z0-9_-]{43}$/', $pkce1['codeVerifier']) === 1, 'PKCE verifier is 43 base64url chars');
assertSame(
    base64UrlEncode(hash('sha256', $pkce1['codeVerifier'], true)),
    $pkce1['codeChallenge'],
    'PKCE challenge matches SHA-256 S256 of verifier'
);
assertTrue($pkce1['codeVerifier'] !== $pkce2['codeVerifier'], 'PKCE verifiers are unique');

// 3. Origin safety checks
$originClient = new Client(
    apiBaseUrl: 'https://licenses.example.com',
    tenant: 'acme',
    product: 'acme-pro',
    siteUrl: 'https://site.example.org',
    installationId: 'inst-wp-12345678',
    publicKey: $pemPublicKey,
    httpTransport: static fn(string $url, array $args): array => ['status' => 200, 'body' => '{}']
);

assertTrue(
    $originClient->isTrustedPackageUrl('https://licenses.example.com/api/v1/tenants/acme/packages/rel-12345'),
    'Accepts valid WordPress package URL on exact Entitle origin'
);
assertTrue(
    $originClient->isTrustedPackageUrl('https://licenses.example.com/api/v1/tenants/acme/packages/acme-pro/assets/a-1/acme-pro.zip'),
    'Accepts valid asset package URL on exact Entitle origin'
);
foreach ([
    'https://evil.example.com/api/v1/tenants/acme/packages/rel-12345',
    'http://licenses.example.com/api/v1/tenants/acme/packages/rel-12345',
    'https://licenses.example.com/api/v1/tenants/other/packages/rel-12345',
    'https://licenses.example.com/api/v1/tenants/acme/packages/other-plugin/assets/a-1/file.zip',
    'https://licenses.example.com/api/v1/tenants/acme/packages/rel-12345?redirect=1',
    'https://licenses.example.com/api/v1/tenants/acme/packages/rel-12345#frag',
    'https://user:pass@licenses.example.com/api/v1/tenants/acme/packages/rel-12345',
    'https://licenses.example.com/api/v1/tenants/acme/packages/..%2fsecret',
] as $badUrl) {
    assertSame(false, $originClient->isTrustedPackageUrl($badUrl), 'Rejects untrusted URL: ' . $badUrl);
}

// 4. Full HTTP lifecycle, offline feature lookup, channel switching, pairing, and AdminSettings rendering
$requests = [];
$expectedSha = hash('sha256', 'fake-plugin-zip-bytes');

$transport = static function (string $url, array $args) use (&$requests, $proofB64, $expectedSha): array {
    $requests[] = ['url' => $url, 'args' => $args];
    $method = $args['method'] ?? 'GET';

    if (str_ends_with($url, '/activate') && $method === 'POST') {
        return [
            'status' => 200,
            'body' => json_encode([
                'token' => 'wp_tok_123',
                'licenseId' => 'lic-wp-1',
                'installationId' => 'inst-wp-12345678',
                'siteAllowance' => 5,
                'paidThrough' => time() * 1000 + 86_400_000,
                'entitlementProof' => $proofB64,
            ], JSON_THROW_ON_ERROR),
        ];
    }
    if (str_ends_with($url, '/activation') && $method === 'GET') {
        return [
            'status' => 200,
            'body' => json_encode([
                'licenseId' => 'lic-wp-1',
                'installationId' => 'inst-wp-12345678',
                'siteAllowance' => 5,
                'paidThrough' => time() * 1000 + 86_400_000,
                'entitled' => true,
                'billingStatus' => 'active',
                'channel' => 'nightly',
                'entitlementProof' => $proofB64,
            ], JSON_THROW_ON_ERROR),
        ];
    }
    if (str_ends_with($url, '/activation/channel') && $method === 'PATCH') {
        return [
            'status' => 200,
            'body' => json_encode(['channel' => 'nightly', 'currentVersion' => '1.4.0', 'ok' => true], JSON_THROW_ON_ERROR),
        ];
    }
    if (str_contains($url, '/updates/acme-pro?channel=nightly') && str_contains($url, 'currentVersion=2.0.0')) {
        return ['status' => 204, 'body' => ''];
    }
    if (str_contains($url, '/updates/acme-pro?channel=nightly')) {
        return [
            'status' => 200,
            'body' => json_encode([
                'releaseId' => 'rel-wp-9',
                'name' => 'Acme Pro',
                'slug' => 'acme-pro',
                'version' => '2.0.0-nightly.1',
                'channel' => 'nightly',
                'download_url' => 'https://licenses.example.com/api/v1/tenants/acme/packages/rel-wp-9',
                'requires' => '6.4',
                'requires_php' => '8.1',
                'sha256' => $expectedSha,
            ], JSON_THROW_ON_ERROR),
        ];
    }
    if (str_ends_with($url, '/updates/report') && $method === 'POST') {
        return ['status' => 200, 'body' => json_encode(['ok' => true], JSON_THROW_ON_ERROR)];
    }
    if (str_ends_with($url, '/activations/pair/start') && $method === 'POST') {
        return [
            'status' => 200,
            'body' => json_encode([
                'deviceCode' => 'pair-dev-1',
                'userCode' => 'WXYZ-1234',
                'verificationUrl' => 'https://licenses.example.com/t/acme/pair?code=WXYZ-1234',
                'expiresAt' => time() * 1000 + 300_000,
            ], JSON_THROW_ON_ERROR),
        ];
    }
    if (str_ends_with($url, '/activations/pair/exchange') && $method === 'POST') {
        return [
            'status' => 200,
            'body' => json_encode([
                'status' => 'approved',
                'token' => 'wp_tok_paired_777',
                'licenseId' => 'lic-wp-1',
                'installationId' => 'inst-wp-12345678',
                'entitlementProof' => $proofB64,
            ], JSON_THROW_ON_ERROR),
        ];
    }
    if (str_ends_with($url, '/deactivate') && $method === 'POST') {
        return ['status' => 200, 'body' => json_encode(['ok' => true], JSON_THROW_ON_ERROR)];
    }

    return ['status' => 404, 'body' => '{"error":{"code":"not_found","message":"Not found"}}'];
};

$client = new Client(
    apiBaseUrl: 'https://licenses.example.com',
    tenant: 'acme',
    product: 'acme-pro',
    siteUrl: 'https://site.example.org',
    installationId: 'inst-wp-12345678',
    publicKey: $pemPublicKey,
    httpTransport: $transport
);

assertSame(false, $client->hasFeature('pro'), 'Feature is false before activation');

$act = $client->activate('DE-WP-KEY');
assertSame('wp_tok_123', $act['token'], 'activate returns token');
assertSame(true, $client->hasFeature('pro'), 'hasFeature verifies Ed25519 proof locally');
assertSame(false, $client->hasFeature('disabledFlag'), 'hasFeature returns false for disabled boolean feature');
assertSame(false, $client->hasFeature('nonexistent'), 'hasFeature returns false for missing feature');
assertSame(10, $client->featureValue('maxSites'), 'featureValue returns numeric feature');
assertSame('agency', $client->featureValue('tier'), 'featureValue returns string feature');

// Verify not-entitled proof fails feature lookup even with valid signature
$revokedProof = signProof(array_merge($payload, ['entitled' => false]), $secretKey);
$client->setOfflineProof($revokedProof);
assertSame(false, $client->hasFeature('pro'), 'Proof with entitled=false denies feature access');
$client->setOfflineProof($proofB64);
assertSame(true, $client->hasFeature('pro'), 'Restored valid proof grants feature access');

// Channel switch & update check
$chan = $client->setChannel('nightly', '1.4.0');
assertSame('nightly', $chan['channel'], 'setChannel switches to nightly');
assertSame('nightly', $client->getChannel(), 'getChannel reflects stored nightly channel');

$status = $client->status();
assertSame(true, $status['entitled'], 'status reports entitled');

$update = $client->checkUpdate('nightly', '1.4.0');
assertTrue(is_array($update), 'checkUpdate returns release metadata');
assertSame('2.0.0-nightly.1', $update['version'] ?? null, 'checkUpdate returns nightly release version');

$upToDate = $client->checkUpdate('nightly', '2.0.0');
assertSame(null, $upToDate, 'checkUpdate returns null on HTTP 204');

$report = $client->reportInstall('rel-wp-9', 'succeeded', '1.4.0');
assertSame(true, $report['ok'] ?? false, 'reportInstall succeeds');

// Updater header scoping check
$updater = new Updater($client, __DIR__ . '/acme-pro.php', '1.4.0');
$foreignArgs = $updater->filterHttpRequestArgs(['headers' => []], 'https://evil.example.com/api/v1/tenants/acme/packages/rel-wp-9');
assertSame(false, isset($foreignArgs['headers']['Authorization']), 'Updater never attaches Bearer token to foreign origin');

// AdminSettings HTML check
$settings = new AdminSettings($client, 'acme-pro-license', 'Acme Pro License', $updater);
$html = $settings->renderHtml('channel_updated');
assertTrue(str_contains($html, 'Connect to Entitle (Keyless)'), 'AdminSettings renders keyless connect button');
assertTrue(str_contains($html, 'Manual License Key'), 'AdminSettings renders manual key fallback');
assertTrue(str_contains($html, 'Mainline (Stable)') && str_contains($html, 'Beta') && str_contains($html, 'Dev') && str_contains($html, 'Nightly'), 'AdminSettings renders release channel selector');
assertSame(Client::CHANNELS, array_keys(AdminSettings::CHANNEL_LABELS), 'The settings selector offers all supported channels');
assertTrue(str_contains($html, 'value="lts"'), 'Long-term support is selectable');
assertTrue(str_contains($html, 'maxSites') && str_contains($html, 'agency'), 'AdminSettings renders active feature entitlements');

// Deactivate clears token & offline features
$client->deactivate();
assertSame(false, $client->isActivated(), 'deactivate clears token');
assertSame(false, $client->hasFeature('pro'), 'deactivate clears cached offline features');

// Keyless browser pairing flow
$started = $client->startBrowserPairing($pkce1['codeChallenge'], 'browser');
assertSame('WXYZ-1234', $started['userCode'] ?? null, 'startBrowserPairing returns userCode');
$exchanged = $client->exchangePairing($started['deviceCode'], $pkce1['codeVerifier']);
assertSame('wp_tok_paired_777', $exchanged['token'] ?? null, 'exchangePairing returns token');
assertSame(true, $client->isActivated(), 'exchangePairing persists token');
assertSame(true, $client->hasFeature('pro'), 'exchangePairing persists offline entitlement proof');

// Redirect rejection test
$redirectClient = new Client(
    apiBaseUrl: 'https://licenses.example.com',
    tenant: 'acme',
    product: 'acme-pro',
    httpTransport: static fn(string $url, array $args): array => ['status' => 302, 'body' => '']
);
$redirectBlocked = false;
try {
    $redirectClient->activate('DE-ANY');
} catch (ApiException $e) {
    $redirectBlocked = ($e->errorCode === 'redirect_blocked');
}
assertTrue($redirectBlocked, 'Client blocks HTTP 3xx redirects');

// Tenant and installationId proof binding + entitled:false clears cached features
$wrongTenantProof = signProof([
    'tenant' => 'other-tenant',
    'product' => 'acme-pro',
    'installationId' => 'inst-wp-bind-1',
    'entitled' => true,
    'features' => ['pro' => true],
], $secretKey);
$wrongInstallProof = signProof([
    'tenant' => 'acme',
    'product' => 'acme-pro',
    'installationId' => 'inst-wp-other',
    'entitled' => true,
    'features' => ['pro' => true],
], $secretKey);
$boundClient = new Client(
    apiBaseUrl: 'https://licenses.example.com',
    tenant: 'acme',
    product: 'acme-pro',
    installationId: 'inst-wp-bind-1',
    publicKey: $pemPublicKey,
    httpTransport: static fn(string $url, array $args): array => ['status' => 200, 'body' => '{}']
);
$boundClient->setOfflineProof($wrongTenantProof);
assertSame(false, $boundClient->hasFeature('pro'), 'Rejects offline proof bound to another tenant');
$boundClient->setOfflineProof($wrongInstallProof);
assertSame(false, $boundClient->hasFeature('pro'), 'Rejects offline proof bound to another installationId');

$revokedFlag = false;
$unkeyedClient = new Client(
    apiBaseUrl: 'https://licenses.example.com',
    tenant: 'acme',
    product: 'acme-pro',
    installationId: 'inst-wp-bind-2',
    httpTransport: static function (string $url, array $args) use (&$revokedFlag): array {
        if (str_ends_with($url, '/activate')) {
            return [
                'status' => 200,
                'body' => json_encode([
                    'token' => 'wp_tok_unkeyed',
                    'licenseId' => 'lic-u',
                    'installationId' => 'inst-wp-bind-2',
                    'siteAllowance' => 1,
                    'paidThrough' => 2000000000000,
                    'features' => ['pro' => true],
                ]),
            ];
        }
        return [
            'status' => 200,
            'body' => json_encode([
                'licenseId' => 'lic-u',
                'installationId' => 'inst-wp-bind-2',
                'siteAllowance' => 1,
                'paidThrough' => 1000,
                'entitled' => !$revokedFlag,
                'billingStatus' => $revokedFlag ? 'revoked' : 'active',
                'features' => ['pro' => true],
            ]),
        ];
    }
);
$unkeyedClient->activate('DE-UNKEYED');
assertSame(true, $unkeyedClient->hasFeature('pro'), 'Active unkeyed client caches features');
$revokedFlag = true;
$unkeyedClient->status();
assertSame(false, $unkeyedClient->hasFeature('pro'), 'entitled:false status clears cached features');

$ended = signProof(['entitled' => true, 'features' => ['pro' => true], 'paidThrough' => $futureMs - 120_000], $secretKey);
$boundClient->setOfflineProof($ended);
assertSame(false, $boundClient->hasFeature('pro'), 'Signed paidThrough is enforced without exp');
$expiredClient = new Client(
    'https://licenses.example.com', 'acme', 'acme-pro', installationId: 'desk-1',
    httpTransport: static fn() => ['status' => 200, 'body' => json_encode([
        'token' => 'old_token', 'paidThrough' => 1000, 'features' => ['pro' => true],
    ])]
);
$expiredClient->activate('DE-LOCAL');
assertSame(false, $expiredClient->hasFeature('pro'), 'Unsigned cache cannot outlive paidThrough');
$deniedClient = new Client(
    'https://licenses.example.com', 'acme', 'acme-pro', installationId: 'desk-1', publicKey: $pemPublicKey,
    httpTransport: static fn(string $url) => ['status' => 200, 'body' => json_encode(str_ends_with($url, '/activate')
        ? ['token' => 'old_token', 'entitlementProof' => $proofB64]
        : ['entitled' => false])]
);
$deniedClient->activate('DE-LOCAL');
assertTrue($deniedClient->hasFeature('pro'), 'Active proof authorizes local access');
$deniedClient->status();
assertSame(false, $deniedClient->hasFeature('pro'), 'Negative status supersedes a saved proof');
$settingsAction = static function (Client $client): string {
    preg_match('/name="action" value="([^"]+)"/', (new AdminSettings($client))->renderHtml(), $matches);
    return $matches[1];
};
foreach ([['https://other.example.com', 'acme', 'desk-1'], ['https://licenses.example.com', 'other', 'desk-1'],
    ['https://licenses.example.com', 'acme', 'desk-2']] as [$url, $tenant, $installation]) {
    $other = new Client($url, $tenant, 'acme-pro', installationId: $installation);
    assertTrue($expiredClient->getOptionPrefix() !== $other->getOptionPrefix(), 'WordPress activation storage separates servers, tenants and installations');
    assertTrue($settingsAction($expiredClient) !== $settingsAction($other), 'Settings forms and pending pairings use the same installation scope');
}

$revokedClient = new Client(
    'https://licenses.example.com', 'acme', 'acme-pro', installationId: 'desk-1', publicKey: $pemPublicKey,
    httpTransport: static fn(string $url) => str_ends_with($url, '/activate')
        ? ['status' => 200, 'body' => json_encode(['token' => 'old_token', 'entitlementProof' => $proofB64])]
        : ['status' => 401, 'body' => '{"error":{"code":"invalid_activation"}}']
);
$revokedClient->activate('DE-LOCAL');
try {
    $revokedClient->status();
    assertTrue(false, 'Revoked activation reports a failure');
} catch (ApiException $e) {
    assertSame('invalid_activation', $e->errorCode, 'The server error reaches the caller');
}
assertSame(false, $revokedClient->isActivated(), 'Revoked token no longer marks the installation active');
assertSame(false, $revokedClient->hasFeature('pro'), 'Revocation clears the signed cache');

$renewable = new Client(
    'https://licenses.example.com', 'acme', 'acme-pro', installationId: 'desk-1', publicKey: $pemPublicKey,
    httpTransport: static fn(string $url) => str_contains($url, '/updates/')
        ? ['status' => 403, 'body' => '{"error":{"code":"not_entitled"}}']
        : ['status' => 200, 'body' => json_encode(['token' => 'renewable_token', 'entitlementProof' => $proofB64])]
);
$renewable->activate('DE-LOCAL');
assertTrue($renewable->hasFeature('pro'), 'Renewable license has access');
try {
    $renewable->checkUpdate();
    assertTrue(false, 'A denied update throws');
} catch (ApiException $e) {
    assertSame('not_entitled', $e->errorCode, 'Update denial reaches the caller');
}
assertSame(false, $renewable->hasFeature('pro'), 'Loss of entitlement drops the cached proof');
assertTrue($renewable->isActivated(), 'The installation remains active for renewal');
$renewable->status();
assertTrue($renewable->hasFeature('pro'), 'Renewal restores access without a second activation');

// Model a WordPress site upgrading from product-only storage.
function get_option(string $key, mixed $default = false): mixed
{
    return $GLOBALS['wpOptions'][$key] ?? $default;
}
function update_option(string $key, mixed $value, bool $autoload): void
{
    $GLOBALS['wpOptions'][$key] = $value;
}
$wpOptions = [
    'entitle_acme_pro_installation_id' => 'installed-site-1',
    'entitle_acme_pro_token' => 'legacy_token',
    'entitle_acme_pro_features' => ['pro' => true],
];
$upgraded = new Client('https://licenses.example.com', 'acme', 'acme-pro');
assertSame('installed-site-1', $upgraded->getInstallationId(), 'Reactivation reuses the site ID');
assertSame(false, $upgraded->isActivated(), 'Ambiguous credentials are not migrated');
assertSame(false, $upgraded->hasFeature('pro'), 'Ambiguous cached grants are not migrated');
unset($wpOptions['entitle_acme_pro_installation_id']);
$restarted = new Client('https://licenses.example.com', 'acme', 'acme-pro');
assertSame('installed-site-1', $restarted->getInstallationId(), 'Migrated site ID survives a restart');
$wpOptions['acme_custom_token'] = 'custom_token';
$custom = new Client('https://licenses.example.com', 'acme', 'acme-pro', optionPrefix: 'acme_custom_');
assertSame('custom_token', $custom->getToken(), 'Custom option prefixes are preserved');

// Exercise the registered callbacks in the order used for single and bulk plugin upgrades.
function add_filter(string $hook, callable $callback, int $priority = 10, int $arguments = 1): void
{
    $GLOBALS['wpCallbacks'][$hook] = $callback;
}
function add_action(string $hook, callable $callback, int $priority = 10, int $arguments = 1): void
{
    add_filter($hook, $callback, $priority, $arguments);
}
function download_url(string $url): string
{
    $file = tempnam(sys_get_temp_dir(), 'entitle-sdk-');
    file_put_contents($file, 'fake-plugin-zip-bytes');
    return $file;
}
$wpCallbacks = [];
$client->setChannel('nightly');
$updater->register();
$plugin = 'tests/acme-pro.php';
$package = 'https://licenses.example.com/api/v1/tenants/acme/packages/rel-wp-9';
foreach (['single', 'bulk'] as $mode) {
    $requests = [];
    $extra = ['plugin' => $plugin];
    if ($mode === 'single') {
        $extra += ['action' => 'update', 'type' => 'plugin'];
    }
    $file = $wpCallbacks['upgrader_pre_download'](false, $package, null, $extra);
    assertTrue(is_string($file), 'Updater verified the downloaded package');
    if (is_string($file)) {
        unlink($file);
    }
    $result = $mode === 'single' ? ['destination' => 'tests'] : (object) ['error' => 'installation failed'];
    $filter = $wpCallbacks['upgrader_install_package_result'];
    $filter([], ['plugin' => 'other/other.php']);
    assertSame($result, $filter($result, $extra), 'Reporting preserves the WordPress result');
    $filter($result, $extra);
    $reports = array_values(array_filter($requests, static fn(array $r) => str_ends_with($r['url'], '/updates/report')));
    assertSame(1, count($reports), "Exactly one report for a {$mode} update");
    $sent = json_decode($reports[0]['args']['body'] ?? '{}', true);
    assertSame($mode === 'single' ? 'succeeded' : 'failed', $sent['status'] ?? null, "Actual {$mode} plugin result is reported");
    assertSame('rel-wp-9', $sent['releaseId'] ?? null, 'Report identifies the verified package');
}

echo "PHP SDK tests complete: {$passed} passed, {$failed} failed.\n";
exit($failed === 0 ? 0 : 1);
