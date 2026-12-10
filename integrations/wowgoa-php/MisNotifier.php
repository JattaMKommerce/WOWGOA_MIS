<?php
/**
 * WOWGOA Sales MIS — change notifier for wowgoa.in (PHP backend).
 *
 * What it does: after any API request that changes data (POST/PUT/PATCH/DELETE), it sends ONE small,
 * HMAC-signed "something changed" ping to the MIS. The MIS then re-reads new/changed leads and bookings
 * from the portal database itself (read-only). No customer data is sent in the ping.
 *
 * Safety: runs after the response has been sent to the customer (fastcgi_finish_request), 2-second timeout,
 * all errors swallowed — the portal can never be slowed down or broken by the MIS being offline.
 *
 * Install (one line near the top of backend/api.php, after config.php is loaded):
 *     require_once __DIR__ . '/MisNotifier.php';
 *     MisNotifier::pingOnShutdown();
 *
 * Configure in backend/.env (same values as the MIS):
 *     MIS_WEBHOOK_URL=https://mis.wowgoa.in/api/v1/mis/webhooks/wowgoa
 *     MIS_WEBHOOK_SECRET=<same value as MIS_WEBHOOK_SECRET_WOWGOA in the MIS>
 */
final class MisNotifier
{
    private static bool $registered = false;

    public static function pingOnShutdown(): void
    {
        if (self::$registered) return;
        $method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
        if (!in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true)) return;
        self::$registered = true;
        register_shutdown_function(static function (): void {
            try {
                if (function_exists('fastcgi_finish_request')) { @fastcgi_finish_request(); }
                self::send('wowgoa.changed', ['action' => (string)($_GET['action'] ?? $_POST['action'] ?? '')]);
            } catch (\Throwable $e) {
                // Never affect the portal.
            }
        });
    }

    public static function send(string $eventType, array $data = []): bool
    {
        $url = self::env('MIS_WEBHOOK_URL');
        $secret = self::env('MIS_WEBHOOK_SECRET');
        if (!$url || !$secret || !function_exists('curl_init')) return false;

        $body = json_encode([
            'external_event_id' => 'wg-' . bin2hex(random_bytes(8)) . '-' . time(),
            'event_type' => $eventType,
            'data' => $data,
        ], JSON_UNESCAPED_SLASHES);
        $signature = 'sha256=' . hash_hmac('sha256', $body, $secret);

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $body,
            CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'X-Signature: ' . $signature],
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 2,
            CURLOPT_TIMEOUT => 2,
        ]);
        curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        return $code === 202;
    }

    private static function env(string $key): ?string
    {
        $v = $_ENV[$key] ?? getenv($key);
        return ($v === false || $v === '') ? null : (string)$v;
    }
}
