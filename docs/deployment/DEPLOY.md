# Deploying ApolloStation (Hostless Node 1 + Node 2)

**Default (since 2026-12-16, MT decision): prebuilt folder deploy.**
Hostless git auto-deploy stays OFF on both nodes. The old git-trigger
release deploy kept failing (superseded races, verify-step failures), so
it no longer deploys anything.

How a deploy happens now:

1. Merge to `main` (or dispatch the release workflow manually).
2. `hostless-three-node-deploy.yml` runs the typecheck release gate and
   detects which node(s) changed. PRs run the gate only — never deploy.
3. It calls `hostless-folder-deploy.yml` as a reusable workflow for only
   the changed node(s): GitHub Actions builds that node's apps (cached),
   packs the prebuilt folder, uploads it to Hostless as a source
   deployment, then polls `/health/ready` until 200 (fails the run if not).
4. One concurrency group serializes folder deploys — no double-deploy
   races, no superseded deployments.

Manual deploy of a single node anytime: dispatch
`hostless-folder-deploy.yml` with node = node1 / node2 / both, or dispatch
the release workflow with change detection off to force selected node(s)
through the same folder path.

Secrets unchanged: `HOSTLESS_NODE1_TOKEN` / `HOSTLESS_NODE2_TOKEN`
(deployments:write, one per Hostless account).
