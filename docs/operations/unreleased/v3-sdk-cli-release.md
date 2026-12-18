# Release the v3 clients (2.1.0)

**Pushing a release tag triggers publication.** The GitHub environments `npm`
and `pypi` have no required reviewers. Complete review before pushing either tag.

- [ ] Select a green commit already on `main`. Confirm 2.1.0 in both npm manifests,
  Python's `pyproject.toml` and `_version.py`, and `^2.1.0` for the CLI's SDK dependency.
- [ ] Check `npm run test:sdk`, Python pytest and strict mypy, and `npm run test:smoke`
  on that commit. The smoke tests install the packed clients and exercise v3.
- [ ] For npm, tag that commit `sdk-v2.1.0`. Pushing it runs `publish-sdk.yml`,
  publishing `@camelai/run` first and then `@camelai/camelrun`.
- [ ] For PyPI, tag the same commit `py-v2.1.0`. Pushing it runs `publish-python.yml`
  for `camelai-run`.
- [ ] Confirm both workflows succeeded. Check `npm view @camelai/run version`,
  `npm view @camelai/camelrun version` and `python -m pip index versions camelai-run`
  for 2.1.0.
- [ ] In clean projects, install the three registry releases at 2.1.0. Verify
  `node --input-type=module -e 'import { CamelRunV3 } from "@camelai/run/v3"'`,
  `camelrun v3 --help` and `python -c 'from camelai_run.v3 import CamelRun, AsyncCamelRun'`.
- [ ] Update the migration guide, package READMEs and changelogs to reflect publication.
