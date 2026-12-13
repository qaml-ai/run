Codemode can download public URLs with `await fetch(url)` under the agent's web access rules.
Save the response with `fs.writeFile(path, await response.arrayBuffer())`. Both `fs.writeFile`
and `tools.write` accept bytes and strings. Direct binary `web_fetch` responses explain how to save the file.
