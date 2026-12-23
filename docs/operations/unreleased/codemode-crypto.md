Agent codemode scripts can call `crypto.randomUUID()` and `crypto.getRandomValues(array)`.
Each script gets fresh randomness and reproduces the same values when it resumes.
`self` is available as an alias for `globalThis`.
