<?php

declare(strict_types=1);

namespace Doublesharp\Entitle;

/**
 * WordPress native update integration:
 * - `pre_set_site_transient_update_plugins`
 * - `plugins_api`
 * - `http_request_args` (scoped Bearer token ONLY for verified Entitle origin + package path)
 * - `upgrader_pre_download` (SHA-256 verification)
 * - `upgrader_install_package_result` (per-plugin install outcome reporting)
 */
class Updater
{
    private Client $client;
    private string $pluginFile;
    private string $pluginBasename;
    private string $pluginSlug;
    private string $currentVersion;
    private string $author;
    private ?string $activeDownloadUrl = null;
    private ?string $pendingReleaseId = null;

    public function __construct(
        Client $client,
        string $pluginFile,
        string $currentVersion,
        string $author = 'Entitle Publisher'
    ) {
        $this->client = $client;
        $this->pluginFile = $pluginFile;
        $this->currentVersion = $currentVersion;
        $this->author = $author;
        $this->pluginBasename = function_exists('plugin_basename')
            ? (string) plugin_basename($pluginFile)
            : basename(dirname($pluginFile)) . '/' . basename($pluginFile);
        $this->pluginSlug = dirname($this->pluginBasename);
    }

    /**
     * Register all WordPress updater filters.
     */
    public function register(): void
    {
        if (!function_exists('add_filter')) {
            return;
        }
        add_filter('pre_set_site_transient_update_plugins', [$this, 'filterUpdateTransient']);
        add_filter('plugins_api', [$this, 'filterPluginsApi'], 10, 3);
        add_filter('http_request_args', [$this, 'filterHttpRequestArgs'], 10, 2);
        add_filter('upgrader_pre_download', [$this, 'filterPreDownload'], 10, 4);
        add_filter('upgrader_install_package_result', [$this, 'filterInstallResult'], PHP_INT_MAX, 2);
    }

    public function clearCache(): void
    {
        if (function_exists('delete_site_transient')) {
            delete_site_transient($this->cacheKey());
            delete_site_transient('update_plugins');
        }
    }

    /**
     * Fetch validated update metadata with transient caching (1h fresh, 24h outage fallback).
     *
     * @return array<string, mixed>|null
     */
    public function getMetadata(bool $force = false): ?array
    {
        if (!$this->client->isActivated()) {
            return null;
        }

        $cached = function_exists('get_site_transient') ? get_site_transient($this->cacheKey()) : false;
        $hour = defined('HOUR_IN_SECONDS') ? (int) HOUR_IN_SECONDS : 3600;
        $day = defined('DAY_IN_SECONDS') ? (int) DAY_IN_SECONDS : 86400;

        if (!$force && is_array($cached) && isset($cached['checked_at']) && $cached['checked_at'] > time() - $hour) {
            return is_array($cached['data'] ?? null) ? $cached['data'] : null;
        }

        try {
            $metadata = $this->client->checkUpdate($this->client->getChannel(), $this->currentVersion);
        } catch (ApiException $e) {
            if (in_array($e->status, [401, 403], true)) {
                if (function_exists('delete_site_transient')) {
                    delete_site_transient($this->cacheKey());
                }
                return null;
            }
            return is_array($cached) && is_array($cached['data'] ?? null) ? $cached['data'] : null;
        }

        if ($metadata === null) {
            if (function_exists('set_site_transient')) {
                set_site_transient($this->cacheKey(), ['checked_at' => time(), 'data' => null], $day);
            }
            return null;
        }

        if (!$this->isValidMetadata($metadata)) {
            return null;
        }

        if (function_exists('set_site_transient')) {
            set_site_transient($this->cacheKey(), ['checked_at' => time(), 'data' => $metadata], $day);
        }
        return $metadata;
    }

    /**
     * Filter `pre_set_site_transient_update_plugins`.
     */
    public function filterUpdateTransient(mixed $transient): mixed
    {
        if (!is_object($transient)) {
            return $transient;
        }

        unset($transient->response[$this->pluginBasename], $transient->no_update[$this->pluginBasename]);
        $metadata = $this->getMetadata();
        if ($metadata === null) {
            return $transient;
        }

        $offer = (object) [
            'id' => $this->client->getTenantBaseUrl() . '/updates/' . $this->client->getProduct(),
            'slug' => $this->pluginSlug,
            'plugin' => $this->pluginBasename,
            'new_version' => (string) $metadata['version'],
            'url' => '',
            'package' => (string) $metadata['download_url'],
            'requires' => (string) ($metadata['requires'] ?? ''),
            'requires_php' => (string) ($metadata['requires_php'] ?? ''),
            'tested' => (string) ($metadata['tested'] ?? ''),
            'sha256' => (string) $metadata['sha256'],
            'channel' => (string) ($metadata['channel'] ?? $this->client->getChannel()),
        ];

        $installed = isset($transient->checked[$this->pluginBasename])
            ? (string) $transient->checked[$this->pluginBasename]
            : $this->currentVersion;
        $bucket = version_compare((string) $metadata['version'], $installed, '>') ? 'response' : 'no_update';
        if (!isset($transient->$bucket) || !is_array($transient->$bucket)) {
            $transient->$bucket = [];
        }
        $transient->{$bucket}[$this->pluginBasename] = $offer;
        return $transient;
    }

    /**
     * Filter `plugins_api` to populate WordPress's native "View details" modal.
     */
    public function filterPluginsApi(mixed $result, string $action, object $args): mixed
    {
        if ($action !== 'plugin_information' || empty($args->slug) || $args->slug !== $this->pluginSlug) {
            return $result;
        }

        $metadata = $this->getMetadata();
        if ($metadata === null) {
            return $result;
        }

        $rawChangelog = '';
        if (isset($metadata['sections']) && is_array($metadata['sections']) && is_string($metadata['sections']['changelog'] ?? null)) {
            $rawChangelog = $metadata['sections']['changelog'];
        }
        $safeChangelog = function_exists('wp_kses_post') ? (string) wp_kses_post($rawChangelog) : htmlspecialchars($rawChangelog, ENT_QUOTES, 'UTF-8');

        return (object) [
            'name' => (string) ($metadata['name'] ?? $this->client->getProduct()),
            'slug' => $this->pluginSlug,
            'version' => (string) $metadata['version'],
            'author' => $this->author,
            'requires' => (string) ($metadata['requires'] ?? ''),
            'requires_php' => (string) ($metadata['requires_php'] ?? ''),
            'tested' => (string) ($metadata['tested'] ?? ''),
            'download_link' => (string) $metadata['download_url'],
            'sections' => ['changelog' => $safeChangelog],
        ];
    }

    /**
     * Filter `http_request_args` to attach Bearer auth ONLY for this updater's active verified download URL.
     *
     * @param array<string, mixed> $args
     * @return array<string, mixed>
     */
    public function filterHttpRequestArgs(array $args, string $url): array
    {
        $token = $this->client->getToken();
        if (
            $token !== null &&
            $this->activeDownloadUrl === $url &&
            $this->client->isTrustedPackageUrl($url)
        ) {
            if (!isset($args['headers']) || !is_array($args['headers'])) {
                $args['headers'] = [];
            }
            foreach (array_keys($args['headers']) as $headerName) {
                if (strtolower((string) $headerName) === 'authorization') {
                    unset($args['headers'][$headerName]);
                }
            }
            $args['headers']['Authorization'] = 'Bearer ' . $token;
            $args['redirection'] = 0;
        }
        return $args;
    }

    /**
     * Filter `upgrader_pre_download` to download with scoped credentials, verify SHA-256, and report failures.
     *
     * @param array<string, mixed> $hookExtra
     */
    public function filterPreDownload(mixed $reply, string $package, mixed $upgrader = null, array $hookExtra = []): mixed
    {
        $attributed = isset($hookExtra['plugin']);
        if ($attributed && $hookExtra['plugin'] !== $this->pluginBasename) {
            return $reply;
        }
        if ($reply !== false) {
            return $reply;
        }
        if (!$this->client->isTrustedPackageUrl($package)) {
            return $attributed
                ? $this->wpError('entitle_untrusted_package', 'Refused to download package from an untrusted origin.')
                : $reply;
        }

        $metadata = $this->getMetadata();
        if ($metadata === null || ($metadata['download_url'] ?? '') !== $package) {
            return $attributed
                ? $this->wpError('entitle_stale_offer', 'Refresh available updates before retrying this package.')
                : $reply;
        }

        $releaseId = $this->extractReleaseId($metadata, $package);
        $this->activeDownloadUrl = $package;
        try {
            $file = function_exists('download_url') ? download_url($package) : $this->wpError('entitle_no_downloader', 'WordPress download_url() is unavailable.');
        } finally {
            $this->activeDownloadUrl = null;
        }

        if ((function_exists('is_wp_error') && is_wp_error($file)) || !is_string($file)) {
            $this->safeReportInstall($releaseId, 'failed', 'download_failed');
            return $this->wpError('entitle_download', 'The package could not be downloaded. Check license access and try again.');
        }

        if (!$this->client->verifyChecksum($file, (string) $metadata['sha256'])) {
            if (function_exists('wp_delete_file')) {
                wp_delete_file($file);
            } elseif (is_file($file)) {
                @unlink($file);
            }
            $this->safeReportInstall($releaseId, 'failed', 'checksum_mismatch');
            return $this->wpError('entitle_checksum', 'Downloaded package failed SHA-256 integrity verification.');
        }

        $this->pendingReleaseId = $releaseId;
        return $file;
    }

    /**
     * The bulk completion list includes failed plugins. Use each package's own result instead.
     *
     * @param array<string, mixed> $hookExtra
     */
    public function filterInstallResult(mixed $result, array $hookExtra): mixed
    {
        if ($this->pendingReleaseId === null || ($hookExtra['plugin'] ?? null) !== $this->pluginBasename) {
            return $result;
        }

        $releaseId = $this->pendingReleaseId;
        $this->pendingReleaseId = null;
        if (is_array($result)) {
            $this->safeReportInstall($releaseId, 'succeeded');
        } else {
            $this->safeReportInstall($releaseId, 'failed', 'install_failed');
        }
        return $result;
    }

    private function cacheKey(): string
    {
        return 'entitle_upd_' . md5(
            $this->client->getTenantBaseUrl() . '|' .
            $this->client->getProduct() . '|' .
            $this->client->getChannel() . '|' .
            ($this->client->getToken() ?? '')
        );
    }

    /**
     * @param array<string, mixed> $data
     */
    private function isValidMetadata(array $data): bool
    {
        foreach (['version', 'download_url', 'sha256'] as $field) {
            if (!isset($data[$field]) || !is_string($data[$field]) || $data[$field] === '') {
                return false;
            }
        }
        return preg_match('/^[a-fA-F0-9]{64}$/D', $data['sha256']) === 1
            && $this->client->isTrustedPackageUrl($data['download_url']);
    }

    /**
     * @param array<string, mixed> $metadata
     */
    private function extractReleaseId(array $metadata, string $packageUrl): ?string
    {
        foreach (['release_id', 'releaseId'] as $field) {
            if (isset($metadata[$field]) && is_string($metadata[$field]) && $metadata[$field] !== '') {
                return $metadata[$field];
            }
        }
        $path = parse_url($packageUrl, PHP_URL_PATH);
        if (is_string($path) && preg_match('~/packages/([A-Za-z0-9-]+)$~', $path, $matches) === 1) {
            return $matches[1];
        }
        return null;
    }

    private function safeReportInstall(?string $releaseId, string $status, ?string $errorCode = null): void
    {
        if ($releaseId === null) {
            return;
        }
        try {
            $this->client->reportInstall($releaseId, $status, $this->currentVersion, $errorCode);
        } catch (\Throwable) {
            // Never interrupt WordPress upgrade flow if telemetry reporting fails.
        }
    }

    private function wpError(string $code, string $message): mixed
    {
        if (class_exists('\\WP_Error')) {
            return new \WP_Error($code, $message);
        }
        return new ApiException(0, $code, $message);
    }
}
