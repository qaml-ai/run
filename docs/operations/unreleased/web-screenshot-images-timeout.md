### `web_screenshot` keeps inline images and waits for the scrape

`includeImages` no longer fails the call when a page image is an inline `data:` URI. A reasonably sized PNG, JPEG or WebP data URL is decoded and returned; SVG, oversized, invalid or unsafe URLs are skipped. One bad image does not fail the screenshot.

A screenshot scrape now waits up to 120 seconds, matching Context.dev's default, instead of the 10 second markdown budget. A timeout is still treated as possibly accepted, so paid fallback stays stopped and a screenshot is never billed twice.
