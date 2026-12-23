# Files

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

On Workers, use `POST /v1/repos` to create a repo and mount it with
`{ repo, path, mode }`. Reads can name a ref or an immutable version.
`/v1/volumes` and its subpaths return 410 on Workers. The volume API and SDK
examples below apply to the Node runtime.

Every agent has files: its own workspace at `/workspace` by default, or the
**volumes** you mount. Files you attach to a message land there, the model works
on them with its file tools and with code, tools save their outputs there, and
you read what the agent made by path.

## Attaching files to a message

```ts
const run = await agent.run("What changed in Q3?", {
  files: ["./q3.pdf", screenshotBytes, new File([csv], "data.csv"), { path: "/workspace/notes.md" }],
});
```

```python
run = await agent.run("What changed in Q3?", files=[Path("q3.pdf"), screenshot_bytes, {"name": "data.csv", "data": csv}, {"path": "/workspace/notes.md"}])
```

A file is bytes, a `Blob` or `File`, `{name, data, contentType?}` (Python
`{"name", "data", "content_type"?}`), a local path
(the Node entry `@camelai/run/node`, or a `str`/`Path` in Python), or
`{path}` for a file already in the agent's mounts. The SDKs upload each first,
streamed, to `uploads/<run id>/<name>` in the agent's workspace, then send the
message referring to them by path, so a retried run never uploads twice.

- At most 20 files per message, each at most 256 MiB.
- Over REST, upload with `PUT /v1/agents/:id/uploads/:requestId/:name`, then
  `POST /v1/agents/:id/prompt {text, requestId, files: [{path}]}`. The prompt also
  takes small files inline, `{name, data: <base64>, contentType?}`, up to 4 MiB in
  all.

## What the model sees

The message carries a line per file, such as
`[File /workspace/uploads/r1/q3.pdf (application/pdf, 2.1 MB)]`, and the file
itself where the model can take it:

| | Shown natively | Limits |
| --- | --- | --- |
| Images (PNG, JPEG, GIF, WebP) | models with image input | 5 MiB and 8,000 px a side each |
| PDFs | Anthropic, Google, OpenAI and OpenRouter models with image input | 16 MiB and 100 pages each |
| Per model request | | The newest 100 images, up to 20 MiB as sent, and 24 MiB of PDFs shown; older ones past that are named only |

An image goes to the model at most 1,568 px a side: a larger one is scaled down
in the request (keeping its shape; the file itself is unchanged), as Anthropic
would scale it anyway, so a conversation with many images stays within every
provider's limits. One that cannot be scaled down is named with why instead.
Inline images (a message's or a tool result's base64) are scaled down as they
enter the transcript.

Audio is transcribed when it is attached, and the model reads the transcript
(see [Voice and audio](voice.md)). Anything else is only named, and the model reads it with its file tools. The
transcript keeps a reference to each file's content, never its bytes, so a file
changed or deleted later still reads as it was when attached.

## The agent's file tools

`read`, `write`, `edit`, `ls`, `glob`, `grep`, `cp` and `mv` work on mount paths
(`/workspace/notes.md`). `read` shows an image or PDF to a model that can view
it. The runtime remembers which version of each file the agent last read or wrote,
so a `write` or `edit` of a file someone else changed since then fails ("changed
since you last read it; read it again") and the model reads again. The model
never sees version numbers; the files API for applications keeps them. An application whose own tools
handle files can leave these out with `fileTools: false` (in a definition, or when
the agent is made): the model then has only `present_file`, and its code still
calls the others (`tools.read`, `tools.write`, …) for its attachments and tool
outputs.

GPT-5 and newer models on the OpenAI and Azure Responses APIs get `apply_patch` for edits. The model sends
V4A patch text directly. In codemode, pass the same text as `patch`.

```js
await tools.apply_patch({ patch: `*** Begin Patch
*** Update File: notes.md
@@
-Status: draft
+Status: final
*** Add File: done.txt
+Ready for review.
*** End Patch` });
```

One patch can add, update, move and delete files under `/workspace`. Use `write` for scratch files in `/tmp`.
Operations run in order. Each update must match the result of earlier operations, including moves.
For example, after moving `notes.md` to `archive.md`, use `*** Update File: archive.md` for the next edit.
The whole patch is verified in memory before one repository write. A failed check leaves every file unchanged.

`*** Add File:` requires an absent path. To replace an existing file, update it or delete it before adding it again.
Moves can overwrite an existing file. To move a file, put `*** Move to: newpath` after its `*** Update File:`
header and include a chunk, even if it contains only context.
Updates keep existing line endings on unchanged lines. Inserted lines use the first ending in the file
or LF by default. Nonempty updates end in a newline.
Matching tries exact lines first, then tolerates whitespace and common Unicode punctuation differences.
If several locations match equally well, the first match after the preceding chunk wins. Use `@@ context`
to anchor the search to a line above the change, or `*** End of File` to require a match at the end.

The other text tools use Pi's implementations. `read({ path, offset?, limit? })` uses a
1-based line offset and a maximum number of lines, with bounded output and a
continuation hint. `write({ path, content })` creates or replaces text, including
files under new directories. `edit` takes one or more replacements against the
original file; each old span must be unique and the spans must not overlap:

```js
await tools.edit({ path: "/workspace/notes.md", edits: [
  { oldText: "Status: draft", newText: "Status: final" },
  { oldText: "Owner: TBD", newText: "Owner: Ana" },
] });
```

`edit` no longer accepts `old`, `new` or `replaceAll`. It returns edit details,
including a diff and patch. In `codemode`, text reads return an object with
`content` and any truncation details. Images and PDFs still use file references when the model can view them. PDF text windows use character
`offset` and `length`. Raw bytes use `encoding: "base64"`, with byte `offset` and
`length` on reads, and base64 `content` on writes. Writes can also set `contentType`.

`cp({ from, to, overwrite? })` copies files between mounts without putting their
contents in the model's context. `mv({ from, to, overwrite? })` moves them;
`cp` needs `recursive: true` for directories. The destination is the exact new
path, and must not exist unless `overwrite: true`. Both return
`{from, to, files, bytes}` and handle at most 1,000 files. Same-volume moves are
atomic renames. Cross-mount moves copy and verify before removing each source;
a failure can leave part of a directory moved. Read-only mounts refuse writes
and moves out of them.

An attached, running shell computer adds `/computer`, a read-write mount of its
home directory (`~`, not `/`). All these tools can use it.
Its files live only as long as the computer session and are gone after it
expires. Use `cp` or `mv` to save results to a volume. With no running session,
paths under `/computer` say to call `computer_start`; with no computer attached,
it is not a mount. See [Computers](computers.md) for transfer limits and examples.

Code in `codemode` calls the same file tools over these mounts:

```js
const csv = await tools.read({ path: "/workspace/data.csv" });
await tools.write({ path: "/workspace/out/report.txt", content: csv.content });
text(await tools.ls({ path: "/workspace/out" }));
```

`fs` is js_exec's, kept on the file tools: `await fs.readFile(path)` (UTF-8 text, or base64 with `"base64"`), `fs.writeFile(path, text or a typed array)`, `fs.appendFile`, `fs.readdir`, `fs.exists` and `fs.mkdir`, also as `require("fs")` and `fs.promises`; its synchronous calls are not there. Read large files in windows with the file tools.

## Files out

A run lists what it wrote: `run.files` (`[{path, version, size, contentType}]`,
every file written, up to 100) and, in `run.raw.presented`, the files the model
handed over with `present_file` (with a caption). Each presented file is also a
`file_presented` event as soon as it is presented, with a signed download `url`.

Read them with the agent's own access:

```ts
const { data, contentType } = await agent.files.download("/workspace/out/chart.png");
const listing = await agent.files.list({ path: "/workspace/out" });
const link = await agent.files.link("/workspace/out/report.pdf", { expiresIn: 3600 }); // for a browser or another service
await agent.files.upload("/workspace/in/config.json", JSON.stringify(config));
```
Python has the same: `agent.files.download(path)` (`.data`, `.content_type`, `.version`), `list(path=...)`,
`link(path, expires_in=...)`, `upload(path, data)`.

Tools of a definition's sources take the agent's files as `{"$file": path}`,
and their file outputs are saved to the workspace: see
[Files in tool calls](tools.md#files-in-tool-calls).

## Volumes

A volume is a shared file tree. Without `mounts`, each agent gets its own
workspace volume at `/workspace`; mount the same volume in several agents to
share files, read-only or read-write:

```ts
const docs = await agents.runtime.createVolume({ name: "shared docs" });
await agents.runtime.volume(docs.id).write("handbook.md", handbook);
const agent = await agents.upsert("support", { mounts: [{ volumeId: docs.id, path: "/docs", mode: "ro" }], … });
```

- Mounts are `{volumeId, path, mode: "ro" | "rw", subpath?, notify?}`. `notify`
  prompts the agent (about a second after, coalesced) when others change files
  under the mount. Only your own volumes can be mounted, and an agent's mounts
  are fixed when it is made: an upsert with other mounts is a 409, unless it
  sends `remount: true`, which sets them between its turns.
- `PUT /v1/agents/:id/mounts` replaces them during a turn too. Mount changes
  apply at the agent's next tool call (a call under way keeps the mounts it
  began with): a removed volume is refused, a read-only one is read-only, and
  one added or swapped in is there at its path, so a tool can swap `/bot` for
  another volume and the model goes on working in it. Tool outputs go to the
  workspace as it is then. The running turn's environment text updates at the
  next run.
- The agent's own workspace stays at `/workspace` beside the mounts you give
  (after them). `{workspace: true}` among them puts it at that position,
  `{workspace: false}` leaves it out, and a mount you give at `/workspace` takes
  its place. The first mount is where relative paths resolve, e.g.
  `[{volumeId, path: "/bot", mode: "rw"}]` has `/bot` first and `/workspace`
  second; `[{workspace: false}]` is no mounts at all.
- `{workspace: true, path: "/scratch"}` mounts the workspace elsewhere, e.g.
  beside a project volume at `/workspace`:
  `[{volumeId: project, path: "/workspace", mode: "rw"}, {workspace: true, path: "/scratch"}]`.
  The path is absolute, written normalized, and clear of the other mounts.
- Attachments are saved under `uploads/<request>/` in the agent's own
  workspace, files tools return under `tool-outputs/`, and the model keeps
  scratch files in `tmp/`, wherever the workspace is mounted (`/workspace/...`
  by default, `/scratch/...` above). Without it, they go to a read-write
  `/workspace`, else the first read-write mount (and an agent with none cannot
  take attachments or tool files).
- An agent's own workspace is deleted with the agent, whether or not it is
  still mounted; volumes it only mounted stay.
- `createVolume({ name }, { idempotencyKey })` (Python
  `create_volume(name=…, idempotency_key=…)`) makes a volume once per key, for a
  day: a retry, or another process, gets the same volume.
- `volume.write(path, data, { version })` writes only if nobody changed the file
  since that version (`0`: it must not exist), `read`, `list`, `remove`,
  `changes(since, { prefix? })`. `runtime.volumes(ids)` reads up to 50 volumes'
  `seq` (and files and bytes) in one request, to see which changed.
- `volume.snapshot()` and `volume.fork({ snapshot })` copy metadata only: a fork
  shares its source's content and diverges independently. The shared content is
  kept for as long as the fork lives, whatever becomes of the source, and let go
  when the fork is deleted. `read`, `list` and `readAll` take `{ snapshot }` to
  read a snapshot as it was.
- `volume.commit(files, { snapshot? })` (`POST /v1/volumes/:id/commit`) writes
  and removes several files as one change. Each file names the `version` it
  expects (`0`: it must not exist) and one of `text`, `data` (bytes; base64 over
  REST), `from: { volume, path?, version? }` (a file of another volume, such as
  a fork of this one) or `delete: true`. Every version is checked and every file
  written together: if any file is at another version, nothing is written and
  the answer is `{ conflicts: [{ path, headVersion }] }` (REST: 409,
  `COMMIT_CONFLICT`). `snapshot: { name?, pinned?, labels? }` takes a snapshot
  of the result in the same change. It answers `{seq, files, removed,
  snapshot?}`; on a Node runtime a snapshot that fails after the files are
  committed answers `snapshot: null` and `snapshotError` (take the snapshot
  again; do not retry the commit). At most 1,000 files, 16 MiB inline and 1 GiB copied a commit.
  Use it to land an agent's work from a fork onto its base: read the fork's
  `changes` since it was made, and commit those paths `from` the fork at the
  base versions the fork started from.
- A snapshot can be pinned (`snapshot({ pinned: true })`, or
  `updateSnapshot(id, { pinned })`, `PATCH /v1/volumes/:id/snapshots/:id`): it is
  kept until unpinned, counts against 10,000 pinned snapshots rather than the
  100 others, and deleting it takes unpinning first or `deleteSnapshot(id,
  { force: true })`. Snapshots take `labels`, your own string map (16 at most),
  and `snapshots({ labels })` (`?label=key:value`) lists those that have them.
  Deleting a volume deletes all its snapshots, pinned ones too.
- `volume.snapshot({ files })` makes a snapshot of the files given (path to
  text or bytes; 1,000 files and 16 MiB at most) instead of the volume, which it
  leaves untouched: for bringing in versions kept elsewhere. It is made whole or
  not at all, and its answer has each file's `sha256` (`contents`).
- `volume.restore(snapshot)` (`POST /v1/volumes/:id/restore {snapshot}`) makes
  the volume as a snapshot was, in place: files the snapshot lacks are removed
  and files that differ are written back, in one write, each a change that
  agents mounting it see. It answers `{snapshot, seq, written, removed}`; the
  snapshot stays.
- `volume.archive({ snapshot?, path?, glob? })` (`GET /v1/volumes/:id/archive`)
  streams the files as a tar.gz, as the volume or a snapshot has them at one
  `seq` (`X-Volume-Seq`), named relative to `path`: for a build that wants the
  whole tree. At most 10,000 files and 1 GiB (else 413).
- `volume.readAll({ prefix?, glob?, snapshot? })` (Python `read_all`) reads every
  matching file with its contents in one request, as the volume was at one `seq`:
  `{seq, files: [{path, size, version, contentType, sha256, text | data}]}`
  (`data` is base64, for files that are not UTF-8 text). Use it to check or
  publish what an agent wrote: nothing written meanwhile shows in it. At most
  1,000 files and 16 MiB a read (a 413 says to narrow `prefix` or `glob`). REST:
  `GET /v1/volumes/:id/files?content=true&prefix=…&snapshot=…`.
- Every file has a content type: the upload's, else sniffed from its bytes and
  name. Downloads are served so a file can never run as the runtime's origin.
- Uploads may take 15 minutes; a volume suits up to about 100,000 files.
- Deleted files, volumes and snapshots stop being stored and billed about a day
  after nothing refers to them any more. A file an agent was sent or shown stays,
  as the agent's history refers to it, until the agent is deleted.

## Signed links

`volume.link(path, options)` or `agent.files.link(path, options)` returns `{url,
expiresAt}`: a URL that downloads (`GET`) or uploads (`PUT`, with `maxBytes` and
`contentType`) that one file without a token, so a browser, a tool server or a
channel moves the bytes directly. Links last 15 minutes by default, at most 24
hours, and cannot be revoked sooner. Downloads take `Range`.

From your server, with your API key, `POST /v1/agents/:id/links {path, method?,
expiresIn?, maxBytes?, contentType?}` signs a link to a file of an agent by the
path the agent sees (`/workspace/report.pdf`), without the agent's token; `POST
/v1/volumes/:id/links` does the same by a volume's own path. Both answer `{url,
method, path, expiresAt}`, and a retry with the same `Idempotency-Key` never
returns the link again.

Enable `file_link` and `file_import` in `builtins` to move files through tools or
machines the runtime has no driver for, such as a VM behind your own MCP server.
The model passes URLs and paths; file bytes travel directly between the runtime
and the other machine.

- `file_link({path, method: "GET" | "PUT", expiresIn?, maxBytes?, contentType?})`
  returns `{url, method, path, expiresAt}`. Paths use the agent's mounts, including
  subpaths. GET needs an existing file. PUT needs a writable path and `maxBytes`
  from 0 to 268,435,456 (256 MiB). These model-created links last 300 seconds by
  default, at most 900. The API and SDK defaults above stay the same.
- Give a GET link to a tool that accepts URLs, or to a remote shell as
  `curl --fail -o report.pdf '<url>'`. Give a PUT link to the remote shell as
  `curl --fail -T result.pdf '<url>'`. Never paste file contents into the model.
  Treat links as credentials: anyone holding one can use it until it expires.
- `file_import({url, to})` saves a public URL at a writable workspace path and
  returns `{path, size, sha256, contentType}`. It streams up to 256 MiB through
  the same outbound guard as `web_fetch`, with a 20-second deadline and at most
  five redirects. Every hop is checked; private and internal addresses are
  refused, including origins allowed for configured tools. HTTP URLs are tried
  over HTTPS unless the operator enables HTTP. Imports count against storage
  quotas. A failed import leaves the previous file version intact.

Files an MCP tool returns (images, audio, embedded blobs, long text resources) are saved under
`/workspace/tool-outputs/<tool>/<call>/`, and the model gets a reference to each. A `resource_link` from a server
with `fileArguments` on is downloaded the same way; from any other server it stays a link, with a hint to use
`file_import`.
Without a workspace mount, MCP results keep their existing behavior.

A volume mount may include `instructions` (at most 4,096 characters per mount and 8,192 across all mounts). The agent sees them beside the mount path and read/write mode under `Mount notes from the agent's owner:`. Whitespace is collapsed to keep each note on one line. Delegate children that inherit mounts inherit these instructions.
