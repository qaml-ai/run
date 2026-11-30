# Projects

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

On Workers, create a keyed repo with `POST /v1/repos` and mount it with
`{ repo, path, mode }`. Publish a version by advancing a ref such as
`published` via `PUT /v1/repos/{id}/refs/published` with `{ version, expect }`.
Serve the tree at that ref. The project SDK below uses the Node volume API.

A project is something an agent builds for your users, a bot, a site, a report,
that your application then runs or serves. The agent works on the files with its
file tools; your application checks them and publishes versions. The pattern:

1. **A volume per project**, made once per key (`projects.create`).
2. **An agent that works in it**, with the volume mounted read-write and its own
   workspace beside it (`project.mount`).
3. **A publish step in your code**: snapshot the volume, read every file at that
   snapshot, check them, and store them where your application keeps what it
   serves (`project.publish`). The snapshot is the version: what you checked is
   exactly what you stored, whatever the agent writes meanwhile.
4. **A `publish` tool the model calls** when its work is ready (`publishTool`),
   which finds the project from the call's signed identity and tells the model
   what to fix when the check fails.

## Making a project

```ts
import { Agents } from "@camelai/run";

const agents = new Agents();
const project = await agents.runtime.projects.create({
  key: `bot-${bot.id}`,
  template: { "bot.ts": starterCode, "README.md": "# My bot\n" },
});
```

- `key` names the project within your account: the first create makes its
  volume, and every later one returns the same volume, for as long as it lives
  (`POST /v1/volumes {key}`; `existing: true` on the later ones). Store
  `project.id` if you like, or create by key every time.
- `template` (path to text or bytes) seeds a new project. It never overwrites a
  file that is there; a project with no files is seeded again, so a create cut
  off half-way finishes on its retry.
- A deleted project's key makes no other (a 409): pick a new key.

## The agent that builds it

```ts
const builder = await agents.upsert(`builder-${bot.id}`, {
  definition: "bot-builder",            // its prompt and tools, including your publish tool
  subject: owner.id, context: { bot: bot.id },
  ...project.mount("/bot"),
});
```

`project.mount(path)` mounts the project's volume read-write at `path`, first,
so relative paths are the project's, keeps the agent's own workspace at
`/workspace` beside it (uploads, tool outputs and scratch files go there, not
into the project), and turns file tools on. To move an existing agent onto a
project, add `remount: true` to its upsert.

## Publishing

```ts
const result = await project.publish({
  prefix: "/",                                  // only these files (default: all)
  validate: files => check(files),              // [] when nothing is wrong
  store: async (files, version) => saveRelease(bot.id, files, version.id),
  keep: 20,                                     // published versions kept (default 20)
});
if (!result.ok) console.log(formatProblems(result.problems));
```

- `files` are `{path, size, contentType, sha256, text | data}`: `text` for UTF-8
  files, base64 `data` for any other (`fileBytes(file)` gives the bytes).
- `validate` returns problems, `{path?, line?, message}`. Any problem keeps the
  version from being published, and its snapshot is deleted. It may return
  `{problems, data}` instead: `data`, whatever the check worked out (a bundle,
  its manifest), reaches `store` as `checked` and comes back in the result
  (`result.checked`, and `published`'s argument in `publishTool`), so `store`
  does not work it out again.
- `store` runs once per version. It gets the version (`{id, seq, name,
  createdAt}`) and `{project, identity}` (the identity when `publishTool`
  published it); keep `version.id` to read that version again with
  `project.files({ version })`.
- `project.versions()` lists the published versions, oldest first. A volume
  keeps at most 100 snapshots, so older versions beyond `keep` are deleted.
- `idempotencyKey` publishes once per key: a retried call gets the version the
  first one made (its check runs again only for its `data`).
- `project.archive({ version?, path? })` gives a version's files (or the
  project as it is) as a tar.gz stream, for a build.
- `publish({ pin: true, labels })` pins the version: kept until
  `project.unpin(version)`, past `keep` (pinned versions do not count against
  it), up to 10,000 of them. Pin releases your application runs, so their source
  is always there; `project.pin(version, labels?)` pins one later.
  `project.versions({ labels })` finds versions by label, e.g.
  `{ release: "v12" }`.
- `project.restore(version)` puts the project back as a version had it, in
  place: the agent working in it sees the files change. The version stays
  published; publish again to make the restored files a new version.

## The publish tool

Give the model a tool that publishes, served by your application with
[`serveTools`](tools.md#served-tools-over-http-for-serverless-and-many-users) and named in the agent's
definition with `auth: { type: "runtime" }`:

```ts
import { publishTool } from "@camelai/run";
import { serveTools } from "@camelai/run/server";

export default {
  fetch: serveTools({
    publish: publishTool({
      // Who the call is for comes from the runtime's signed token, never from the model.
      project: identity => agents.runtime.projects.get(volumeOfBot(identity.context.bot)),
      validate: files => check(files),
      store: (files, version, { identity }) => saveRelease(String(identity!.context.bot), files, version.id),
    }),
  }, { runtime: "https://run.camelai.com", tenant: "acme" }),
};
```

An agent whose project changes during its life (one builder per user that
moves its `/bot` mount from bot to bot with `remount: true`) has no project in
its identity: its `context` was fixed when it was made. Look up what it has
mounted now instead, from the agent the call came from:

```ts
project: async identity => {
  const mount = (await agents.runtime.mounts(identity.agent)).find(entry => entry.path === "/bot");
  if (!mount) throw new Error("No bot is open in this builder");
  return agents.runtime.projects.get(mount.volumeId);
},
```

Check that the volume is one of the user's projects (a key or row of yours
names it) before you publish it: the mount was set by your code, but the lookup
is what decides which project a publish reaches.

It takes no arguments. On success the model gets `{published: true, version}`;
otherwise the call fails with the problems, one a line (`/bot.ts:12: …`), so the
model fixes them and publishes again. A retried call publishes once: the
runtime sends each call's idempotency key. A client that sends none gets a new
version for every call.

## In Python

`camelai_run.projects` has the same helper, async:

```python
from camelai_run.projects import Projects, publish_tool

projects = Projects(agents.runtime)
project = await projects.create(f"bot-{bot.id}", template={"bot.py": starter})
builder = await agents.upsert(f"builder-{bot.id}", definition="bot-builder", subject=owner.id, context={"bot": bot.id}, **project.mount("/bot"))
result = await project.publish(validate=check, store=lambda files, version, about: save_release(bot.id, files, version["id"]))

app = serve_tools([publish_tool(project=lambda identity: projects.get(volume_of_bot(identity.context["bot"])), validate=check, store=save)], runtime=RUNTIME, tenant="acme")
```

`publish_tool` works in `serve_tools` (ASGI) and in `camelai_run.sync.serve_tools`
(WSGI: Django, Flask). Files are dicts with `"text"` or base64 `"data"`
(`file_bytes(file)` gives the bytes).

## Security

- **Derive the project from identity.** `project(identity)` reads who the call
  is for from the runtime's signed token (`subject`, `context`), which you set
  when you made the agent and the model cannot change. Never take a project id,
  a path or a version from the model's arguments.
- **Check what you read, not what the model says.** `publish` reads the files
  server-side from a snapshot; the model never hands you content. Treat every
  file as untrusted input: validate it, and run it only where your application
  runs untrusted code.
- **Keep the agent to its project.** Give the builder the project's volume and
  its own workspace, nothing else of yours. Its own token can read and write its
  mounts; your API key, which reads every project, stays on your server.
- **Store versions, serve versions.** Serve what `store` kept for a published
  version, never the live volume, which the agent may be changing.

## From the REST API

| | |
| --- | --- |
| make or find a project's volume | `POST /v1/volumes {name, key}` |
| mount it beside the workspace | `mounts: [{volumeId, path: "/bot", mode: "rw"}, {workspace: true}]` on `POST /v1/agents` (`remount: true` on an upsert to change them) |
| take a version | `POST /v1/volumes/:id/snapshots {name}` |
| read every file of it at once | `GET /v1/volumes/:id/files?content=true&snapshot=snap_…` |
| list and delete versions | `GET /v1/volumes/:id/snapshots`, `DELETE /v1/volumes/:id/snapshots/:snapshot` |
| restore a version in place | `POST /v1/volumes/:id/restore {snapshot}` |
| pin a version, label it | `PATCH /v1/volumes/:id/snapshots/:snapshot {pinned, labels}`, or `pinned`/`labels` on the create |
| bring in a version kept elsewhere | `POST /v1/volumes/:id/snapshots {name, files, pinned, labels}` |
| download a version as a tar.gz | `GET /v1/volumes/:id/archive?snapshot=snap_…` |
