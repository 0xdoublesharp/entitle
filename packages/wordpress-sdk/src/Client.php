<?php

declare(strict_types=1);

namespace Doublesharp\Entitle;

use InvalidArgumentException;

/**
 * WordPress and PHP HTTP client for Entitle licensing, release channels,
 * keyless browser pairing, update discovery, install telemetry, and offline
 * Ed25519 entitlement proof verification.
 */
class Client
{
    public const CHANNELS = ['mainline', 'beta', 'dev', 'nightly', 'lts'];

    /** ASN.1 DER SubjectPublicKeyInfo prefix for Ed25519 public keys (12 bytes). */
    private const ED25519_SPKI_PREFIX = "\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00";

    private string $origin;
    private string $scheme;
    private string $tenantPath;
    private string $tenantBaseUrl;
    private string $tenant;
    private string $product;
    private string $siteUrl;
    private ?string $installationId;
    private ?string $publicKey;
    private string $optionPrefix;

    /** @var callable|null */
    private $httpTransport;

    /** @var array<string, mixed> */
    private array $memoryStore = [];

    private bool $useWordPressOptions;

    /**
     * @param string        $apiBaseUrl     Entitle server origin or tenant API URL (HTTPS required outside localhost).
     * @param string        $tenant         Publisher tenant slug (e.g. "acme").
     * @param string        $product        Product slug (e.g. "my-plugin").
     * @param string|null   $siteUrl        Site URL; defaults to WordPress home_url() when available.
     * @param string|null   $installationId Persistent installation UUID; auto-generated and persisted when omitted.
     * @param string|null   $publicKey      Optional Ed25519 public key (SPKI PEM or raw 32-byte key) for offline proofs.
     * @param string|null   $optionPrefix   WordPress option prefix scoped per product.
     * @param callable|null $httpTransport  Optional transport `fn(string $url, array $args): array{status:int,body:string,headers?:array<string,string>}`.
     * @param bool          $allowHttp      Allow plain HTTP for non-localhost testing environments.
     */
    public function __construct(
        string $apiBaseUrl,
        string $tenant,
        string $product,
        ?string $siteUrl = null,
        ?string $installationId = null,
        ?string $publicKey = null,
        ?string $optionPrefix = null,
        ?callable $httpTransport = null,
        bool $allowHttp = false
    ) {
        if (!preg_match('/^[a-z0-9]+(?:-[a-z0-9]+)*$/D', $tenant)) {
            throw new InvalidArgumentException('Invalid Entitle tenant slug.');
        }
        if (!preg_match('/^[a-z0-9]+(?:-[a-z0-9]+)*$/D', $product)) {
            throw new InvalidArgumentException('Invalid Entitle product slug.');
        }

        $parts = parse_url(rtrim($apiBaseUrl, '/'));
        if (
            !is_array($parts) ||
            empty($parts['scheme']) ||
            empty($parts['host']) ||
            isset($parts['user']) ||
            isset($parts['pass']) ||
            isset($parts['query']) ||
            isset($parts['fragment'])
        ) {
            throw new InvalidArgumentException('apiBaseUrl must be a clean URL without credentials, query, or fragment.');
        }

        $scheme = strtolower($parts['scheme']);
        $host = strtolower($parts['host']);
        $isLocal = in_array($host, ['localhost', '127.0.0.1', '[::1]'], true);
        if ($scheme !== 'https' && !(($allowHttp || $isLocal) && $scheme === 'http')) {
            throw new InvalidArgumentException('apiBaseUrl must use HTTPS (or HTTP only for localhost/testing).');
        }

        $port = isset($parts['port']) ? ':' . $parts['port'] : '';
        $this->scheme = $scheme;
        $this->origin = $scheme . '://' . $host . $port;

        $basePath = isset($parts['path']) ? rtrim($parts['path'], '/') : '';
        $expectedSuffix = '/api/v1/tenants/' . $tenant;
        $this->tenantPath = str_ends_with($basePath, $expectedSuffix)
            ? $basePath
            : $basePath . $expectedSuffix;
        $this->tenantBaseUrl = $this->origin . $this->tenantPath;
        $this->tenant = $tenant;
        $this->product = $product;
        $this->siteUrl = $siteUrl ?? (function_exists('home_url') ? (string) home_url() : 'https://localhost');
        $this->installationId = $installationId;
        $this->publicKey = $publicKey;
        $scope = json_encode([$this->tenantBaseUrl, $product, $installationId ?: null], JSON_THROW_ON_ERROR);
        $this->optionPrefix = $optionPrefix ?? ('entitle_' . hash('sha256', $scope) . '_');
        $this->httpTransport = $httpTransport;
        $this->useWordPressOptions = $httpTransport === null && function_exists('get_option') && function_exists('update_option');
        if ($this->useWordPressOptions && $optionPrefix === null && !$installationId && !$this->getStored('installation_id')) {
            // Keep the existing seat on upgrade, but never copy unscoped credentials.
            $legacyId = get_option('entitle_' . str_replace('-', '_', $product) . '_installation_id', null);
            if (is_string($legacyId) && $legacyId !== '') {
                $this->setStored('installation_id', $legacyId);
            }
        }
    }

    public function getTenantBaseUrl(): string
    {
        return $this->tenantBaseUrl;
    }

    public function getTenant(): string
    {
        return $this->tenant;
    }

    public function getProduct(): string
    {
        return $this->product;
    }

    public function getSiteUrl(): string
    {
        return $this->siteUrl;
    }

    public function getOptionPrefix(): string
    {
        return $this->optionPrefix;
    }

    /**
     * Return a persistent UUID v4 retained across upgrades and deactivation.
     */
    public function getInstallationId(): string
    {
        if ($this->installationId !== null && $this->installationId !== '') {
            return $this->installationId;
        }
        $stored = $this->getStored('installation_id');
        if (is_string($stored) && $stored !== '') {
            $this->installationId = $stored;
            return $stored;
        }
        $uuid = function_exists('wp_generate_uuid4') ? (string) wp_generate_uuid4() : self::generateUuid4();
        if ($this->useWordPressOptions && function_exists('add_option')) {
            add_option($this->optionPrefix . 'installation_id', $uuid, '', false);
            $winner = get_option($this->optionPrefix . 'installation_id', $uuid);
            $uuid = is_string($winner) && $winner !== '' ? $winner : $uuid;
        } else {
            $this->setStored('installation_id', $uuid);
        }
        $this->installationId = $uuid;
        return $uuid;
    }

    public function getToken(): ?string
    {
        $token = $this->getStored('token');
        return is_string($token) && preg_match('/^[A-Za-z0-9_-]{1,1024}$/D', $token) === 1 ? $token : null;
    }

    public function isActivated(): bool
    {
        return $this->getToken() !== null;
    }

    public function getChannel(): string
    {
        $channel = $this->getStored('channel');
        return is_string($channel) && in_array($channel, self::CHANNELS, true) ? $channel : 'mainline';
    }

    public function getEntitlementProof(): ?string
    {
        $proof = $this->getStored('entitlement_proof');
        return is_string($proof) && $proof !== '' ? $proof : null;
    }

    public function setOfflineProof(?string $proof): void
    {
        $this->deleteStored('features');
        $this->deleteStored('paid_through');
        if ($proof === null || $proof === '') {
            $this->deleteStored('entitlement_proof');
            return;
        }
        $this->setStored('entitlement_proof', $proof);
    }

    /**
     * @return array<string, bool|int|float|string>
     */
    public function getFeatures(): array
    {
        $features = $this->resolveLocalFeatures();
        return $features ?? [];
    }

    /**
     * Activate a license key and store only the returned activation token and entitlement cache.
     *
     * @return array<string, mixed>
     */
    public function activate(string $licenseKey, ?string $installationLabel = null): array
    {
        $trimmed = trim($licenseKey);
        if ($trimmed === '' || strlen($trimmed) > 200) {
            throw new ApiException(400, 'invalid_license_key', 'Enter a valid license key.');
        }

        $body = [
            'key' => $trimmed,
            'product' => $this->product,
            'installationId' => $this->getInstallationId(),
            'siteUrl' => $this->siteUrl,
        ];
        if ($installationLabel !== null && trim($installationLabel) !== '') {
            $body['installationLabel'] = trim($installationLabel);
        }

        $result = $this->request('/activate', 'POST', $body, false);
        if (
            empty($result['token']) ||
            !is_string($result['token']) ||
            preg_match('/^[A-Za-z0-9_-]{1,1024}$/D', $result['token']) !== 1 ||
            (isset($result['installationId']) && $result['installationId'] !== $this->getInstallationId())
        ) {
            throw new ApiException(502, 'invalid_activation_response', 'The licensing service returned an invalid activation.');
        }

        $this->setStored('token', $result['token']);
        $this->cacheEntitlementsFromResponse($result);
        return $result;
    }

    /**
     * Deactivate this installation on the server and clear locally stored credentials.
     *
     * @return array<string, mixed>
     */
    public function deactivate(): array
    {
        try {
            $result = $this->request('/deactivate', 'POST', (object) [], true);
        } catch (ApiException $e) {
            if ($e->errorCode !== 'invalid_activation') {
                throw $e;
            }
            $result = ['ok' => true];
        }

        $this->clearActivation();
        return $result;
    }

    private function clearActivation(): void
    {
        $this->deleteStored('token');
        $this->setOfflineProof(null);
        $this->deleteStored('channel');
    }

    /**
     * Fetch activation status and update cached offline entitlement proof and features.
     *
     * @return array<string, mixed>
     */
    public function status(): array
    {
        $result = $this->request('/activation', 'GET', null, true);
        $this->cacheEntitlementsFromResponse($result);
        return $result;
    }

    /**
     * Switch this installation's release channel (`mainline`, `beta`, `dev`, `nightly`, `lts`).
     *
     * @return array<string, mixed>
     */
    public function setChannel(string $channel, ?string $currentVersion = null): array
    {
        if (!in_array($channel, self::CHANNELS, true)) {
            throw new ApiException(400, 'invalid_channel', 'Unsupported release channel.');
        }

        $body = ['channel' => $channel];
        if ($currentVersion !== null && $currentVersion !== '') {
            $body['currentVersion'] = $currentVersion;
        }

        $result = $this->request('/activation/channel', 'PATCH', $body, true);
        $savedChannel = isset($result['channel']) && is_string($result['channel']) && in_array($result['channel'], self::CHANNELS, true)
            ? $result['channel']
            : $channel;
        $this->setStored('channel', $savedChannel);
        return $result;
    }

    /**
     * Check for an available WordPress release on the configured or requested channel.
     * Returns null on HTTP 204 (no update available).
     *
     * @return array<string, mixed>|null
     */
    public function checkUpdate(?string $channel = null, ?string $currentVersion = null): ?array
    {
        $selectedChannel = $channel ?? $this->getChannel();
        if (!in_array($selectedChannel, self::CHANNELS, true)) {
            throw new ApiException(400, 'invalid_channel', 'Unsupported release channel.');
        }

        $params = ['channel' => $selectedChannel];
        if ($currentVersion !== null && $currentVersion !== '') {
            $params['currentVersion'] = $currentVersion;
        }

        $path = '/updates/' . rawurlencode($this->product) . '?' . http_build_query($params, '', '&', PHP_QUERY_RFC3986);
        $result = $this->request($path, 'GET', null, true, true);
        if ($result === null) {
            return null;
        }
        if (isset($result['download_url']) && (!is_string($result['download_url']) || !$this->isTrustedPackageUrl($result['download_url']))) {
            throw new ApiException(502, 'untrusted_url', 'Update feed returned an untrusted package URL.');
        }
        return $result;
    }

    /**
     * Report release install outcome (`succeeded` or `failed`) for rollout health tracking.
     *
     * @return array<string, mixed>
     */
    public function reportInstall(
        string $releaseId,
        string $status,
        ?string $fromVersion = null,
        ?string $errorCode = null
    ): array {
        if (!in_array($status, ['succeeded', 'failed'], true)) {
            throw new ApiException(400, 'invalid_install_status', 'Status must be succeeded or failed.');
        }

        $body = [
            'releaseId' => $releaseId,
            'status' => $status,
        ];
        if ($fromVersion !== null && $fromVersion !== '') {
            $body['fromVersion'] = $fromVersion;
        }
        if ($errorCode !== null && $errorCode !== '') {
            $body['errorCode'] = $errorCode;
        }

        return $this->request('/updates/report', 'POST', $body, true);
    }

    /**
     * Start keyless browser or device pairing with optional PKCE S256 code challenge.
     *
     * @return array<string, mixed>
     */
    public function startBrowserPairing(
        ?string $codeChallenge = null,
        string $kind = 'browser',
        ?string $installationLabel = null
    ): array {
        $body = [
            'product' => $this->product,
            'installationId' => $this->getInstallationId(),
            'siteUrl' => $this->siteUrl,
            'kind' => $kind,
        ];
        if ($codeChallenge !== null && $codeChallenge !== '') {
            $body['codeChallenge'] = $codeChallenge;
        }
        if ($installationLabel !== null && trim($installationLabel) !== '') {
            $body['installationLabel'] = trim($installationLabel);
        }

        return $this->request('/activations/pair/start', 'POST', $body, false);
    }

    /**
     * Exchange or poll a pairing code; persists activation token and entitlement proof once approved.
     *
     * @return array<string, mixed>
     */
    public function exchangePairing(string $deviceCode, ?string $codeVerifier = null): array
    {
        $body = ['deviceCode' => $deviceCode];
        if ($codeVerifier !== null && $codeVerifier !== '') {
            $body['codeVerifier'] = $codeVerifier;
        }

        $result = $this->request('/activations/pair/exchange', 'POST', $body, false);
        if (
            isset($result['token']) &&
            is_string($result['token']) &&
            preg_match('/^[A-Za-z0-9_-]{1,1024}$/D', $result['token']) === 1
        ) {
            $this->setStored('token', $result['token']);
            $this->cacheEntitlementsFromResponse($result);
        }
        return $result;
    }

    /**
     * Generate a cryptographically random RFC 7636 PKCE verifier and S256 challenge.
     *
     * @return array{codeVerifier: string, codeChallenge: string}
     */
    public static function createPkcePair(): array
    {
        $verifier = self::base64UrlEncode(random_bytes(32));
        $challenge = self::base64UrlEncode(hash('sha256', $verifier, true));
        return [
            'codeVerifier' => $verifier,
            'codeChallenge' => $challenge,
        ];
    }

    /**
     * Verify a compact Ed25519 entitlement proof formatted as `base64url(payload).base64url(sig)`.
     * Accepts either a SubjectPublicKeyInfo PEM public key or a raw 32-byte Ed25519 public key.
     *
     * @return array<string, mixed>|null Decoded payload on success, or null on any verification failure.
     */
    public static function verifyOfflineProof(string $token, string $publicKey, ?int $nowMs = null): ?array
    {
        $rawPublicKey = self::extractEd25519PublicKey($publicKey);
        if ($rawPublicKey === null) {
            return null;
        }

        $parts = explode('.', $token);
        if (count($parts) !== 2) {
            return null;
        }
        [$payloadB64, $sigB64] = $parts;
        if (
            $payloadB64 === '' ||
            $sigB64 === '' ||
            preg_match('/^[A-Za-z0-9_-]+$/D', $payloadB64) !== 1 ||
            preg_match('/^[A-Za-z0-9_-]+$/D', $sigB64) !== 1
        ) {
            return null;
        }

        $payloadBytes = self::base64UrlDecode($payloadB64);
        $sigBytes = self::base64UrlDecode($sigB64);
        if (
            $payloadBytes === null ||
            $sigBytes === null ||
            $payloadBytes === '' ||
            strlen($sigBytes) !== SODIUM_CRYPTO_SIGN_BYTES ||
            self::base64UrlEncode($payloadBytes) !== $payloadB64 ||
            self::base64UrlEncode($sigBytes) !== $sigB64
        ) {
            return null;
        }

        $verified =
            sodium_crypto_sign_verify_detached($sigBytes, $payloadB64, $rawPublicKey) ||
            sodium_crypto_sign_verify_detached($sigBytes, $payloadBytes, $rawPublicKey);
        if (!$verified) {
            return null;
        }

        $decoded = json_decode($payloadBytes, true);
        if (!is_array($decoded) || array_is_list($decoded)) {
            return null;
        }

        $now = $nowMs ?? (int) round(microtime(true) * 1000);
        return self::validProofTimes($decoded, $now) ? $decoded : null;
    }

    private static function validProofTimes(array $payload, int $now): bool
    {
        foreach (['paidThrough', 'exp', 'nbf'] as $field) {
            if (!array_key_exists($field, $payload)) {
                continue;
            }
            $value = $payload[$field];
            if ((!is_int($value) && !is_float($value)) || !is_finite($value)) {
                return false;
            }
            $time = $field === 'paidThrough' ? $value : self::normalizeEpochMs($value);
            if ($field === 'nbf' ? $time > $now : $time <= $now) {
                return false;
            }
        }
        return true;
    }

    /**
     * Evaluate a feature entitlement locally without any network call.
     */
    public function hasFeature(string $key): bool
    {
        $value = $this->featureValue($key);
        if (is_bool($value)) {
            return $value;
        }
        if (is_int($value) || is_float($value)) {
            return $value > 0;
        }
        if (is_string($value)) {
            $normalized = strtolower(trim($value));
            return $normalized !== '' && $normalized !== 'false' && $normalized !== '0';
        }
        return false;
    }

    /**
     * Read a local feature entitlement value (boolean, number, string, or null if absent).
     */
    public function featureValue(string $key): mixed
    {
        $features = $this->resolveLocalFeatures();
        if ($features === null || !array_key_exists($key, $features)) {
            return null;
        }
        return $features[$key];
    }

    /**
     * Strictly verify a download URL belongs to the configured Entitle origin and tenant package path.
     */
    public function isTrustedPackageUrl(string $url): bool
    {
        if ($url === '' || preg_match('/(?:%2f|%5c|\.\.)/i', $url) === 1) {
            return false;
        }
        $parts = parse_url($url);
        if (
            !is_array($parts) ||
            empty($parts['scheme']) ||
            empty($parts['host']) ||
            isset($parts['user']) ||
            isset($parts['pass']) ||
            isset($parts['query']) ||
            isset($parts['fragment']) ||
            !isset($parts['path'])
        ) {
            return false;
        }

        $scheme = strtolower($parts['scheme']);
        $host = strtolower($parts['host']);
        $port = isset($parts['port']) ? ':' . $parts['port'] : '';
        if ($scheme !== $this->scheme || ($scheme . '://' . $host . $port) !== $this->origin) {
            return false;
        }

        $quotedTenantPath = preg_quote($this->tenantPath, '~');
        $quotedProduct = preg_quote($this->product, '~');
        $wpPattern = '~^' . $quotedTenantPath . '/packages/[A-Za-z0-9-]+$~D';
        $assetPattern = '~^' . $quotedTenantPath . '/packages/' . $quotedProduct . '/assets/[A-Za-z0-9-]+/[^/%?#]+$~D';

        return preg_match($wpPattern, $parts['path']) === 1 || preg_match($assetPattern, $parts['path']) === 1;
    }

    /**
     * Verify a downloaded file against its expected lowercase SHA-256 hex digest.
     */
    public function verifyChecksum(string $filePath, string $expectedSha256): bool
    {
        if (preg_match('/^[a-fA-F0-9]{64}$/D', $expectedSha256) !== 1 || !is_file($filePath)) {
            return false;
        }
        $actual = hash_file('sha256', $filePath);
        if (!is_string($actual)) {
            return false;
        }
        return hash_equals(strtolower($expectedSha256), strtolower($actual));
    }

    /**
     * @return array<string, bool|int|float|string>|null
     */
    private function resolveLocalFeatures(?int $nowMs = null): ?array
    {
        $now = $nowMs ?? (int) round(microtime(true) * 1000);
        $paidThrough = $this->getStored('paid_through');
        if ($paidThrough !== null && (!is_numeric($paidThrough) || (float) $paidThrough <= $now)) {
            return null;
        }
        $proof = $this->getEntitlementProof();
        if ($this->publicKey !== null && $this->publicKey !== '') {
            if ($proof === null) {
                return null;
            }
            $verified = self::verifyOfflineProof($proof, $this->publicKey, $nowMs);
            if ($verified === null) {
                return null;
            }
            if (isset($verified['entitled']) && $verified['entitled'] === false) {
                return null;
            }
            if (isset($verified['tenant']) && is_string($verified['tenant']) && $verified['tenant'] !== $this->tenant) {
                return null;
            }
            if (isset($verified['product']) && is_string($verified['product']) && $verified['product'] !== $this->product) {
                return null;
            }
            if (isset($verified['installationId']) && is_string($verified['installationId']) && $verified['installationId'] !== $this->getInstallationId()) {
                return null;
            }
            return isset($verified['features']) && is_array($verified['features'])
                ? self::sanitizeFeatures($verified['features'])
                : [];
        }

        $cached = $this->getStored('features');
        if (is_array($cached)) {
            return self::sanitizeFeatures($cached);
        }

        if ($proof !== null) {
            $parts = explode('.', $proof);
            if (count($parts) === 2) {
                $raw = self::base64UrlDecode($parts[0]);
                if ($raw !== null) {
                    $decoded = json_decode($raw, true);
                    if (is_array($decoded)) {
                        if (!self::validProofTimes($decoded, $now)) {
                            return null;
                        }
                        if (isset($decoded['entitled']) && $decoded['entitled'] === false) {
                            return null;
                        }
                        if (isset($decoded['features']) && is_array($decoded['features'])) {
                            return self::sanitizeFeatures($decoded['features']);
                        }
                    }
                }
            }
        }

        return null;
    }

    /**
     * @param array<string, mixed> $response
     */
    private function cacheEntitlementsFromResponse(array $response): void
    {
        $entitled = ($response['entitled'] ?? true) !== false;
        if ($entitled && isset($response['entitlementProof']) && is_string($response['entitlementProof'])) {
            $this->setStored('entitlement_proof', $response['entitlementProof']);
        } else {
            $this->deleteStored('entitlement_proof');
        }
        if ($entitled && isset($response['features']) && is_array($response['features'])) {
            $this->setStored('features', self::sanitizeFeatures($response['features']));
        } else {
            $this->deleteStored('features');
        }
        if (isset($response['paidThrough'])) {
            $this->setStored('paid_through', $response['paidThrough']);
        } else {
            $this->deleteStored('paid_through');
        }
        if (isset($response['channel']) && is_string($response['channel']) && in_array($response['channel'], self::CHANNELS, true)) {
            $this->setStored('channel', $response['channel']);
        }
    }

    /**
     * @param array<string, mixed>|object|null $body
     * @return array<string, mixed>|null
     */
    private function request(
        string $path,
        string $method = 'GET',
        array|object|null $body = null,
        bool $authenticated = true,
        bool $allow204 = false
    ): ?array {
        $headers = ['Accept' => 'application/json'];
        if ($authenticated) {
            $token = $this->getToken();
            if ($token === null) {
                throw new ApiException(401, 'not_activated', 'Activate a license before making authenticated requests.');
            }
            $headers['Authorization'] = 'Bearer ' . $token;
        }

        $encodedBody = null;
        if ($body !== null) {
            $headers['Content-Type'] = 'application/json';
            $encodedBody = json_encode($body, JSON_THROW_ON_ERROR);
        }

        $url = $this->tenantBaseUrl . $path;
        $args = [
            'method' => $method,
            'timeout' => 15,
            'redirection' => 0,
            'headers' => $headers,
        ];
        if ($encodedBody !== null) {
            $args['body'] = $encodedBody;
        }

        if ($this->httpTransport !== null) {
            $reply = ($this->httpTransport)($url, $args);
            $status = (int) ($reply['status'] ?? 0);
            $rawBody = (string) ($reply['body'] ?? '');
            $replyHeaders = is_array($reply['headers'] ?? null) ? $reply['headers'] : [];
        } elseif (function_exists('wp_remote_request')) {
            $reply = wp_remote_request($url, $args);
            if (function_exists('is_wp_error') && is_wp_error($reply)) {
                throw new ApiException(0, 'transport_error', 'The licensing service is unavailable. Try again later.');
            }
            $status = (int) wp_remote_retrieve_response_code($reply);
            $rawBody = (string) wp_remote_retrieve_body($reply);
            $reqIdHeader = wp_remote_retrieve_header($reply, 'x-request-id');
            $replyHeaders = is_string($reqIdHeader) && $reqIdHeader !== '' ? ['x-request-id' => $reqIdHeader] : [];
        } else {
            throw new ApiException(0, 'transport_unavailable', 'No WordPress HTTP API or custom HTTP transport is configured.');
        }

        $headerReqId = null;
        foreach ($replyHeaders as $k => $v) {
            if (strtolower((string) $k) === 'x-request-id' && is_string($v) && $v !== '') {
                $headerReqId = $v;
                break;
            }
        }

        if ($status >= 300 && $status < 400) {
            throw new ApiException($status, 'redirect_blocked', 'Redirects are not permitted for Entitle API requests.', $headerReqId);
        }
        if ($allow204 && $status === 204) {
            return null;
        }
        if ($status < 200 || $status >= 300) {
            $decoded = json_decode($rawBody, true);
            if (is_array($decoded) && isset($decoded['error']) && is_array($decoded['error'])) {
                $code = is_string($decoded['error']['code'] ?? null) ? $decoded['error']['code'] : 'http_' . $status;
                if ($authenticated && $token === $this->getToken()) {
                    if ($status === 401 && $code === 'invalid_activation') {
                        $this->clearActivation();
                    } elseif ($status === 403 && $code === 'not_entitled') {
                        $this->setOfflineProof(null);
                    }
                }
                $msg = is_string($decoded['error']['message'] ?? null) ? $decoded['error']['message'] : 'Licensing request failed.';
                $reqId = is_string($decoded['error']['requestId'] ?? null) ? $decoded['error']['requestId'] : $headerReqId;
                throw new ApiException($status, $code, $msg, $reqId);
            }
            throw new ApiException($status, 'http_' . $status, 'Licensing request failed with HTTP ' . $status . '.', $headerReqId);
        }

        if ($rawBody === '') {
            return [];
        }
        $data = json_decode($rawBody, true);
        if (!is_array($data)) {
            throw new ApiException($status, 'invalid_response', 'The licensing service returned an invalid JSON response.', $headerReqId);
        }
        return $data;
    }

    private function getStored(string $key): mixed
    {
        if ($this->useWordPressOptions) {
            $val = get_option($this->optionPrefix . $key, null);
            return $val === false ? null : $val;
        }
        return $this->memoryStore[$key] ?? null;
    }

    private function setStored(string $key, mixed $value): void
    {
        if ($this->useWordPressOptions) {
            update_option($this->optionPrefix . $key, $value, false);
            return;
        }
        $this->memoryStore[$key] = $value;
    }

    private function deleteStored(string $key): void
    {
        if ($this->useWordPressOptions && function_exists('delete_option')) {
            delete_option($this->optionPrefix . $key);
            return;
        }
        unset($this->memoryStore[$key]);
    }

    private static function extractEd25519PublicKey(string $publicKey): ?string
    {
        if (strlen($publicKey) === SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES) {
            return $publicKey;
        }

        $trimmed = trim($publicKey);
        if ($trimmed === '') {
            return null;
        }

        if (str_contains($trimmed, '-----BEGIN PUBLIC KEY-----')) {
            $stripped = preg_replace('/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/', '', $trimmed);
            if (!is_string($stripped) || $stripped === '') {
                return null;
            }
            $der = base64_decode($stripped, true);
            if (
                is_string($der) &&
                strlen($der) === 44 &&
                str_starts_with($der, self::ED25519_SPKI_PREFIX)
            ) {
                return substr($der, 12, SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES);
            }
            return null;
        }

        if (strlen($trimmed) === 64 && ctype_xdigit($trimmed)) {
            $bin = hex2bin($trimmed);
            return is_string($bin) && strlen($bin) === SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES ? $bin : null;
        }

        $decoded = self::base64UrlDecode($trimmed);
        if ($decoded !== null) {
            if (strlen($decoded) === SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES) {
                return $decoded;
            }
            if (strlen($decoded) === 44 && str_starts_with($decoded, self::ED25519_SPKI_PREFIX)) {
                return substr($decoded, 12, SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES);
            }
        }

        $std = base64_decode($trimmed, true);
        if (is_string($std)) {
            if (strlen($std) === SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES) {
                return $std;
            }
            if (strlen($std) === 44 && str_starts_with($std, self::ED25519_SPKI_PREFIX)) {
                return substr($std, 12, SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES);
            }
        }

        return null;
    }

    /**
     * @param array<mixed, mixed> $features
     * @return array<string, bool|int|float|string>
     */
    private static function sanitizeFeatures(array $features): array
    {
        $out = [];
        foreach ($features as $k => $v) {
            if (is_string($k) && (is_bool($v) || is_int($v) || is_float($v) || is_string($v))) {
                $out[$k] = $v;
            }
        }
        return $out;
    }

    private static function normalizeEpochMs(int|float $value): float
    {
        return $value < 1_000_000_000_000 ? $value * 1000.0 : (float) $value;
    }

    private static function base64UrlEncode(string $data): string
    {
        return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
    }

    private static function base64UrlDecode(string $data): ?string
    {
        $padded = strtr($data, '-_', '+/');
        $remainder = strlen($padded) % 4;
        if ($remainder === 1) {
            return null;
        }
        if ($remainder > 0) {
            $padded .= str_repeat('=', 4 - $remainder);
        }
        $decoded = base64_decode($padded, true);
        return is_string($decoded) ? $decoded : null;
    }

    private static function generateUuid4(): string
    {
        $bytes = random_bytes(16);
        $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
        $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
    }
}
