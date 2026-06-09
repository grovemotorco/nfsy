# Changesets

This directory holds pending version-bump notes managed by
[changesets](https://github.com/changesets/changesets).

Add a note with `npx changeset` — pick the bump kind (patch / minor / major)
and write a one-liner describing the change. On merge to `main`, the release
workflow opens a "Version Packages" PR that consumes these notes; merging
that PR publishes to npm.
