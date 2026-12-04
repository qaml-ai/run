### Managed Agents API: an environment's packages start building when the environment is created

Before, `POST /anthropic/v1/environments` stored the environment, and its packages (`apt`, `pip`, `npm` and the
rest) started building only at its first session. Now the build starts when the environment is created, or when an
update changes its `config`, as the OpenAI Agents API facade already does. The build runs under the same key its
sessions use, so the first session finds it built or still building instead of starting it.

- The response does not wait for the build, and a build failure surfaces at the first session, as before.
- A build is billed as any environment build is. An environment that is created and never used now builds once.
- New log lines: `cma_environment_prebuild` and `cma_environment_prebuild_failed`.

#### Config changes

None.
