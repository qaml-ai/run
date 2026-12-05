### Workspaces: commands after a large install no longer re-read the whole workspace

After every bash command the sandbox works out which workspace files changed. It used to read and hash every file it
had written since boot, changed or not: with a Python venv in the workspace that added 1.4 to 1.9 s to every later
command, even `true`. It now compares each file's size, inode, mode and timestamps with those it kept at the last
commit, and reads only the files that differ.

- A file changed within 2 s of the check is read again on the next command, so a change within one timestamp tick is
  never missed.
- Needs the new camelFS container image. No API or config change.
