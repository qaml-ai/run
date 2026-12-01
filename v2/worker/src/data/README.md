# Disposable email domains

Source: https://github.com/disposable-email-domains/disposable-email-domains

Vendored on 2026-11-29 from commit `9cf2bee345b0276e1b65cee7484beb51e5c715b1` (upstream commit date: 2026-11-21T22:35:18Z).
List: `disposable_email_blocklist.conf`. License: CC0, copied in `disposable-email-domains.LICENSE.txt`.

SHA-256 of the unmodified list: `00c87dbccd3c77e54d37d6d8e133e97647d98e60f37038c70ad6f9673de3a575`.

Refresh the list and license from a reviewed upstream commit, then regenerate the TypeScript array from the nonempty text lines. Never fetch the list at request time. Matching includes subdomains; `DISPOSABLE_DOMAINS_EXTRA` adds comma-separated domains.

Local additions live in `disposable-email-domains.local.ts`, not in the vendored list, so the upstream file and its
checksum stay unmodified. They are domains seen in confirmed signup abuse; keep them when the upstream list is
refreshed.
