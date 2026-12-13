<?php

declare(strict_types=1);

namespace Doublesharp\Entitle;

use RuntimeException;

/**
 * Exception raised when an Entitle API request or local safety check fails.
 */
class ApiException extends RuntimeException
{
    public readonly int $status;
    public readonly string $errorCode;
    public readonly ?string $requestId;

    public function __construct(
        int $status,
        string $errorCode,
        string $message,
        ?string $requestId = null
    ) {
        parent::__construct($message, $status);
        $this->status = $status;
        $this->errorCode = $errorCode;
        $this->requestId = $requestId;
    }
}
