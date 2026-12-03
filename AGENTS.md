# Minecraft Stand — agent notes

A standalone Node ≥22 tool: job contract, immutable input store, runner, Minecraft backends, queue, transport and
optional step adapters. No npm dependencies, Firebase, Git or application configuration at runtime. A released archive
must run outside a checkout and without node_modules. Read README.md, INSTALL.md and MIGRATION.md for the contracts.

- Work in a separate git worktree. Keep main clean. Imports use node builtins or this repository's modules only.
- Pack-specific settings and scripts are inputs or optional adapters; keep the lifecycle generic.
- All user-visible output, comments and commit messages are Russian. Agent documentation is English.
- Every .mjs/.java/package.json change changes code identity. A passport must identify exactly the executed bytes.
  Keep published releases immutable; changes after publication require a new version and acceptance evidence.
- Verify archive reproducibility with two `node cli.mjs archive --out <temporary-dir>` calls and byte comparison.
  Unpack outside the checkout and compare its `identity` to `node cli.mjs identity`. CI performs these checks.
- Format changed files with Prettier using .prettierrc. Use meaningful temporary fixtures outside the repository for
  lifecycle/transport/adapter changes. Real game acceptance needs an installed worker, pinned distributions and a
  queued declaration; fixtures alone do not establish Minecraft acceptance.
- Current platform boundary: Linux worker, macOS sender, Linux sender through the sender bridge. Native Windows and a
  network-isolated full NeoForge chain are not accepted. Retain required loopback networking when designing isolation.
- Record release notes in CHANGELOG.md; publishing a public GitHub Release requires the owner's explicit instruction.
