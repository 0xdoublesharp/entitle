# `doublesharp/entitle-wordpress`

Official WordPress & PHP 8.1+ Composer SDK for [Entitle](https://entitle.doublesharp.com) licensing, release channels (`mainline`, `beta`, `dev`, `nightly`, `lts`), keyless PKCE browser pairing, SHA-256 verified plugin updates, install outcome reporting, and offline Ed25519 entitlement proofs.

## Installation

```bash
composer require doublesharp/entitle-wordpress
```

## WordPress Plugin Integration

```php
<?php
/**
 * Plugin Name: Acme Pro
 * Version: 1.4.0
 */

defined('ABSPATH') || exit;

require_once __DIR__ . '/vendor/autoload.php';

use Doublesharp\Entitle\AdminSettings;
use Doublesharp\Entitle\Client;
use Doublesharp\Entitle\Updater;

$entitle = new Client(
    apiBaseUrl: 'https://licenses.example.com',
    tenant: 'acme',
    product: 'acme-pro',
    publicKey: <<<'PEM'
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA...your-tenant-ed25519-public-key...
-----END PUBLIC KEY-----
PEM
);

// 1. Native WordPress Updates + View Details + SHA-256 verified downloads + install reporting
$updater = new Updater($entitle, __FILE__, '1.4.0', 'Acme Software');
$updater->register();

// 2. Drop-in Settings -> License & Updates page (Keyless Connect, Manual Key, Release Channel, Features)
$settings = new AdminSettings($entitle, 'acme-pro-license', 'Acme Pro License', $updater);
$settings->register();

// 3. Evaluate offline Ed25519 feature entitlements locally (zero network round-trip)
if ($entitle->hasFeature('advanced-reports')) {
    // Show available reports using the cached entitlement.
}
```

## Local state

The default WordPress options separate activations by server, tenant, product and any explicit installation ID. On upgrade from product-only options, reconnect once. The SDK keeps the generated installation ID so the same site can reuse its seat. If you supply a custom `optionPrefix`, use a distinct prefix per installation. Cached grants expire at `paidThrough` even if the service is offline.

## Running Tests

```bash
php packages/wordpress-sdk/tests/ClientTest.php
```
