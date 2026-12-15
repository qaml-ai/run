`history_search` now returns JSON text for every successful search, including searches of attached stores.
Use `JSON.parse(await tools.history_search({ query })).hits` in codemode. The array is empty when nothing
matches. Callers that parsed the previous numbered text should switch to the array.
