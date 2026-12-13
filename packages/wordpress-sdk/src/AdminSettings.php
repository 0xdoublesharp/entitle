<?php

declare(strict_types=1);

namespace Doublesharp\Entitle;

/**
 * Drop-in WordPress admin settings page helper providing:
 * - Connect to Entitle (Keyless PKCE browser pairing)
 * - Manual license key activation / deactivation fallback
 * - Release channel selector (Mainline / Beta / Dev / Nightly / LTS)
 * - Active offline feature entitlements summary
 */
class AdminSettings
{
    public const CHANNEL_LABELS = [
        'mainline' => 'Mainline (Stable)',
        'beta' => 'Beta',
        'dev' => 'Dev',
        'nightly' => 'Nightly',
        'lts' => 'Long-term support (LTS)',
    ];

    private Client $client;
    private string $pageSlug;
    private string $pageTitle;
    private ?Updater $updater;
    private string $actionPrefix;

    public function __construct(
        Client $client,
        string $pageSlug = 'entitle-license',
        string $pageTitle = 'License & Updates',
        ?Updater $updater = null
    ) {
        $this->client = $client;
        $this->pageSlug = $pageSlug;
        $this->pageTitle = $pageTitle;
        $this->updater = $updater;
        $this->actionPrefix = 'entitle_' . hash('sha256', $client->getOptionPrefix());
    }

    /**
     * Register WordPress Settings menu and form handlers.
     */
    public function register(): void
    {
        if (!function_exists('add_action')) {
            return;
        }
        add_action('admin_menu', [$this, 'registerMenu']);
        add_action('admin_post_' . $this->actionPrefix . '_save', [$this, 'handlePost']);
        add_action('admin_init', [$this, 'maybeCompletePairing']);
    }

    public function registerMenu(): void
    {
        if (!function_exists('add_options_page')) {
            return;
        }
        add_options_page(
            $this->pageTitle,
            $this->pageTitle,
            'manage_options',
            $this->pageSlug,
            [$this, 'render']
        );
    }

    public function render(): void
    {
        if (function_exists('current_user_can') && !current_user_can('manage_options')) {
            return;
        }
        echo $this->renderHtml();
    }

    /**
     * Render the settings panel HTML (safe for both WordPress runtime and unit tests).
     */
    public function renderHtml(?string $noticeCode = null): string
    {
        $activated = $this->client->isActivated();
        $channel = $this->client->getChannel();
        $features = $this->client->getFeatures();
        $actionUrl = function_exists('admin_url') ? (string) admin_url('admin-post.php') : 'admin-post.php';
        $nonceField = function_exists('wp_nonce_field')
            ? (string) wp_nonce_field($this->actionPrefix . '_save', '_wpnonce', true, false)
            : '<input type="hidden" name="_wpnonce" value="nonce">';

        $noticeHtml = '';
        $code = $noticeCode ?? (isset($_GET['entitle_notice']) && is_string($_GET['entitle_notice']) ? $_GET['entitle_notice'] : null);
        $messages = [
            'activated' => 'License activated.',
            'deactivated' => 'License deactivated.',
            'channel_updated' => 'Release channel updated.',
            'paired' => 'Connected to Entitle via keyless pairing.',
            'pending' => 'Approve the connection in Entitle, then click Complete Connection.',
            'failed' => 'The licensing request could not be completed. Verify your key or connection and retry.',
        ];
        if ($code !== null && isset($messages[$code])) {
            $noticeHtml = '<div class="notice notice-info"><p>' . self::escapeHtml($messages[$code]) . '</p></div>';
        }

        $pendingPairing = $this->getPendingPairing();
        $keylessSection = '<div class="card" style="max-width:680px;margin-top:16px;">'
            . '<h2>Connect to Entitle (Keyless)</h2>'
            . '<p>Connect this WordPress site directly to your Entitle account without copying a license key.</p>'
            . '<form method="post" action="' . self::escapeHtml($actionUrl) . '">'
            . $nonceField
            . '<input type="hidden" name="action" value="' . self::escapeHtml($this->actionPrefix . '_save') . '">'
            . '<button type="submit" name="entitle_op" value="pair_start" class="button button-primary">Connect to Entitle (Keyless)</button>';

        if (is_array($pendingPairing) && !empty($pendingPairing['userCode'])) {
            $keylessSection .= ' <button type="submit" name="entitle_op" value="pair_complete" class="button button-secondary">Complete Connection</button>';
            $keylessSection .= '<p>Verification code: <code>' . self::escapeHtml((string) $pendingPairing['userCode']) . '</code>';
            if (!empty($pendingPairing['verificationUrl'])) {
                $keylessSection .= ' — <a href="' . self::escapeHtml((string) $pendingPairing['verificationUrl']) . '" target="_blank" rel="noopener noreferrer">Open Entitle approval page</a>';
            }
            $keylessSection .= '</p>';
        }
        $keylessSection .= '</form></div>';

        $manualSection = '<div class="card" style="max-width:680px;margin-top:16px;">'
            . '<h2>Manual License Key</h2>'
            . '<p>Status: <strong>' . ($activated ? 'Activated' : 'Not activated') . '</strong></p>'
            . '<form method="post" action="' . self::escapeHtml($actionUrl) . '">'
            . $nonceField
            . '<input type="hidden" name="action" value="' . self::escapeHtml($this->actionPrefix . '_save') . '">'
            . '<p><label for="entitle-license-key">License key</label><br>'
            . '<input id="entitle-license-key" type="password" name="license_key" value="" autocomplete="off" class="regular-text"></p>'
            . '<p><button type="submit" name="entitle_op" value="activate" class="button button-primary">Activate License</button>';
        if ($activated) {
            $manualSection .= ' <button type="submit" name="entitle_op" value="deactivate" class="button button-secondary">Deactivate</button>';
        }
        $manualSection .= '</p></form></div>';

        $optionsHtml = '';
        foreach (self::CHANNEL_LABELS as $value => $label) {
            $selected = $channel === $value ? ' selected' : '';
            $optionsHtml .= '<option value="' . self::escapeHtml($value) . '"' . $selected . '>' . self::escapeHtml($label) . '</option>';
        }

        $channelSection = '<div class="card" style="max-width:680px;margin-top:16px;">'
            . '<h2>Release Channel</h2>'
            . '<form method="post" action="' . self::escapeHtml($actionUrl) . '">'
            . $nonceField
            . '<input type="hidden" name="action" value="' . self::escapeHtml($this->actionPrefix . '_save') . '">'
            . '<p><label for="entitle-release-channel">Update channel</label> '
            . '<select id="entitle-release-channel" name="release_channel">' . $optionsHtml . '</select> '
            . '<button type="submit" name="entitle_op" value="set_channel" class="button button-secondary">Save Channel</button></p>'
            . '</form></div>';

        $featuresList = '';
        if (count($features) === 0) {
            $featuresList = '<p>No active feature entitlements cached yet.</p>';
        } else {
            $featuresList = '<ul>';
            foreach ($features as $featureKey => $featureVal) {
                $displayVal = is_bool($featureVal) ? ($featureVal ? 'Enabled' : 'Disabled') : (string) $featureVal;
                $featuresList .= '<li><code>' . self::escapeHtml($featureKey) . '</code>: <strong>' . self::escapeHtml($displayVal) . '</strong></li>';
            }
            $featuresList .= '</ul>';
        }

        $featuresSection = '<div class="card" style="max-width:680px;margin-top:16px;">'
            . '<h2>Active Feature Entitlements</h2>'
            . $featuresList
            . '</div>';

        return '<div class="wrap">'
            . '<h1>' . self::escapeHtml($this->pageTitle) . '</h1>'
            . '<p>Installed features keep working after license expiration or during licensing-service outages.</p>'
            . $noticeHtml
            . $keylessSection
            . $manualSection
            . $channelSection
            . $featuresSection
            . '</div>';
    }

    public function handlePost(): void
    {
        if (function_exists('current_user_can') && !current_user_can('manage_options')) {
            if (function_exists('wp_die')) {
                wp_die('Access denied.', '', ['response' => 403]);
            }
            return;
        }
        if (function_exists('check_admin_referer')) {
            check_admin_referer($this->actionPrefix . '_save');
        }

        $op = isset($_POST['entitle_op']) && is_string($_POST['entitle_op']) ? $_POST['entitle_op'] : '';
        $notice = 'failed';

        try {
            if ($op === 'activate') {
                $rawKey = isset($_POST['license_key']) && is_string($_POST['license_key']) ? $_POST['license_key'] : '';
                if (function_exists('wp_unslash')) {
                    $rawKey = (string) wp_unslash($rawKey);
                }
                $this->client->activate($rawKey);
                $this->updater?->clearCache();
                $notice = 'activated';
            } elseif ($op === 'deactivate') {
                $this->client->deactivate();
                $this->updater?->clearCache();
                $notice = 'deactivated';
            } elseif ($op === 'set_channel') {
                $channel = isset($_POST['release_channel']) && is_string($_POST['release_channel']) ? $_POST['release_channel'] : 'mainline';
                $this->client->setChannel($channel);
                $this->updater?->clearCache();
                $notice = 'channel_updated';
            } elseif ($op === 'pair_start') {
                $pkce = Client::createPkcePair();
                $started = $this->client->startBrowserPairing($pkce['codeChallenge'], 'browser');
                $this->setPendingPairing([
                    'deviceCode' => (string) ($started['deviceCode'] ?? ''),
                    'userCode' => (string) ($started['userCode'] ?? ''),
                    'verificationUrl' => (string) ($started['verificationUrl'] ?? ''),
                    'codeVerifier' => $pkce['codeVerifier'],
                ]);
                $notice = 'pending';
            } elseif ($op === 'pair_complete') {
                $pending = $this->getPendingPairing();
                if (is_array($pending) && !empty($pending['deviceCode'])) {
                    $exchanged = $this->client->exchangePairing(
                        (string) $pending['deviceCode'],
                        isset($pending['codeVerifier']) ? (string) $pending['codeVerifier'] : null
                    );
                    if (!empty($exchanged['token'])) {
                        $this->clearPendingPairing();
                        $this->updater?->clearCache();
                        $notice = 'paired';
                    } else {
                        $notice = 'pending';
                    }
                }
            }
        } catch (ApiException) {
            $notice = 'failed';
        }

        if (function_exists('wp_safe_redirect') && function_exists('add_query_arg') && function_exists('admin_url')) {
            wp_safe_redirect(add_query_arg('entitle_notice', $notice, admin_url('options-general.php?page=' . $this->pageSlug)));
            exit;
        }
    }

    public function maybeCompletePairing(): void
    {
        if (
            !isset($_GET['page'], $_GET['entitle_pair_complete']) ||
            $_GET['page'] !== $this->pageSlug ||
            (function_exists('current_user_can') && !current_user_can('manage_options'))
        ) {
            return;
        }
        $pending = $this->getPendingPairing();
        if (!is_array($pending) || empty($pending['deviceCode'])) {
            return;
        }
        try {
            $exchanged = $this->client->exchangePairing(
                (string) $pending['deviceCode'],
                isset($pending['codeVerifier']) ? (string) $pending['codeVerifier'] : null
            );
            if (!empty($exchanged['token'])) {
                $this->clearPendingPairing();
                $this->updater?->clearCache();
            }
        } catch (ApiException) {
            // Keep pending pairing for manual completion retry.
        }
    }

    /**
     * @return array<string, string>|null
     */
    private function getPendingPairing(): ?array
    {
        if (!function_exists('get_transient')) {
            return null;
        }
        $val = get_transient($this->actionPrefix . '_pairing');
        return is_array($val) ? $val : null;
    }

    /**
     * @param array<string, string> $data
     */
    private function setPendingPairing(array $data): void
    {
        if (function_exists('set_transient')) {
            set_transient($this->actionPrefix . '_pairing', $data, 900);
        }
    }

    private function clearPendingPairing(): void
    {
        if (function_exists('delete_transient')) {
            delete_transient($this->actionPrefix . '_pairing');
        }
    }

    private static function escapeHtml(string $value): string
    {
        if (function_exists('esc_html')) {
            return (string) esc_html($value);
        }
        return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }
}
