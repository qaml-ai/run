Codemode scripts can parse nested tool results larger than the model's 50 KiB text preview.
If a result is too large to save for replay, the call rejects with an explanation. Check
`web_fetch`'s `truncated` flag to see whether it shortened the page body.
