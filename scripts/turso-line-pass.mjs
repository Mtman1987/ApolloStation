/**
 * turso-line-pass.mjs - READ-ONLY line-level pass for the Turso bridge
 * inventory.
 *
 * Reads each manifest-listed file IN FULL and writes one combined digest
 * (turso-line-pass-digest.md): per file - path, byte count, line count,
 * SHA-256, then the full contents. The digest is uploaded as the
 * "turso-line-pass-digest" workflow artifact.
 *
 * Strictly read-only: this script only reads files from the checked-out
 * repository and writes the single digest file. It never prints secret
 * values: any listed file whose name matches *.env*, *secret*,
 * *credential*, or *.pem is skipped and listed by name only.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";

const FILES = [
  "packages/turso-http/index.mjs",
  "packages/turso-http/index.d.ts",
  "packages/turso-http/package.json",
  "packages/async-json-store/index.mjs",
  "packages/async-json-store/index.d.ts",
  "packages/async-json-store/factory.mjs",
  "packages/async-json-store/factory.d.ts",
  "packages/async-json-store/dev-store.mjs",
  "packages/async-json-store/dev-store-client.mjs",
  "apps/spmt-service/src/turso-hydrate.ts",
  "apps/spmt-service/src/turso-sync.ts",
  "tools/apollo-bulletin/turso-store.mjs",
  "tools/apollo-bulletin/server.mjs",
  "tools/apollo-bulletin/cron-tick.mjs",
  "scripts/migrate-dsh-lounge-to-turso.mjs",
  "scripts/migrate-dsh-mtfixit-to-turso.mjs",
  "scripts/migrate-dsh-raid-pile-to-turso.mjs",
  "scripts/migrate-nebula-action-activity-to-turso.mjs",
  "scripts/migrate-nebula-game-mixes-to-turso.mjs",
  "scripts/migrate-nebula-game-runtime-to-turso.mjs",
  "scripts/migrate-nebula-tabletop-to-turso.mjs",
  "scripts/migrate-nebula-tag-to-turso.mjs",
  "scripts/migrate-streamweaver-bic-to-turso.mjs",
  "scripts/migrate-streamweaver-bot-action-replies-to-turso.mjs",
  "scripts/migrate-streamweaver-generation-to-turso.mjs",
  "scripts/migrate-streamweaver-rides-to-turso.mjs",
  "scripts/migrate-streamweaver-social-reactions-to-turso.mjs",
  "scripts/spmt-xp-to-turso.mjs",
  "scripts/promote-seed-xp-workspaces.mjs",
  "scripts/migrate-sqlite-to-turso.mjs",
  "scripts/import-recovered-json-manifest-to-turso.mjs",
  "scripts/import-recovery-archives-to-turso.mjs",
  "scripts/stage-recovered-json-to-turso.mjs",
  "scripts/import-staged-nebula-tag-to-turso.mjs",
  ".github/workflows/turso-migration-adapter.yml",
  "scripts/turso-recon.mjs",
  ".github/workflows/turso-recon.yml",
  ".github/workflows/hostless-three-node-deploy.yml",
  "apps/discord-stream-hub/src/lounge-presence.ts",
  "apps/discord-stream-hub/src/lounge-overlay.ts",
  "apps/discord-stream-hub/src/lounge-state.ts",
  "apps/discord-stream-hub/src/raid-pile.ts",
  "apps/discord-stream-hub/src/raid-train.ts",
  "apps/discord-stream-hub/src/async-raid-pile-store.ts",
  "apps/discord-stream-hub/src/async-mtfixit-intake.ts",
  "apps/discord-stream-hub/src/lounge-avatar.ts",
  "apps/nebula-arcade/src/async-arcade-activity-store.ts",
  "apps/nebula-arcade/src/async-game-action-store.ts",
  "apps/nebula-arcade/src/async-game-input-store.ts",
  "apps/nebula-arcade/src/async-game-runtime-store.ts",
  "apps/nebula-arcade/src/async-network-store.ts",
  "apps/nebula-arcade/src/async-tabletop-runtime.ts",
  "apps/nebula-arcade/src/async-tag-record-store.ts",
  "apps/nebula-arcade/src/mosaic-record-store.ts",
  "apps/streamweaver/src/async-bic-store.ts",
  "apps/streamweaver/src/async-bot-action-replies.ts",
  "apps/streamweaver/src/async-generation-settings.ts",
  "apps/streamweaver/src/async-ride-store.ts",
  "apps/streamweaver/src/async-social-reaction-store.ts",
  "scripts/hostless/dev-store.mjs",
  "scripts/hostless/dev-store-json.mjs"
];

const SKIP_NAME = /(\.env|secret|credential|\.pem)/i;
const OUTPUT = "turso-line-pass-digest.md";

const out = [];
out.push("# Turso line-pass digest (read-only)");
out.push("");
out.push(`Generated: ${new Date().toISOString()}`);
out.push(`Files requested: ${FILES.length}`);
out.push("");

const skipped = [];
const missing = [];
let included = 0;

for (const path of FILES) {
  const name = basename(path);
  if (SKIP_NAME.test(name)) {
    skipped.push(path);
    continue;
  }
  if (!existsSync(path)) {
    missing.push(path);
    continue;
  }
  const buffer = readFileSync(path);
  const text = buffer.toString("utf8");
  const lineCount = text.length === 0 ? 0 : text.split("\n").length;
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  included += 1;
  out.push("=".repeat(78));
  out.push(`FILE: ${path}`);
  out.push(`Bytes: ${buffer.length}`);
  out.push(`Lines: ${lineCount}`);
  out.push(`SHA-256: ${sha256}`);
  out.push("-".repeat(78));
  out.push(text);
  out.push("");
}

out.push("=".repeat(78));
out.push("END OF DIGEST");
out.push(`Included: ${included}`);
out.push(`Missing: ${missing.length}`);
for (const path of missing) out.push(`MISSING: ${path}`);
out.push(`Skipped by name guard (names only): ${skipped.length}`);
for (const path of skipped) out.push(`SKIPPED: ${path}`);
out.push("");

writeFileSync(OUTPUT, out.join("\n"));
console.log(`turso-line-pass: included=${included} missing=${missing.length} skipped=${skipped.length}`);
console.log(`Digest written to ${OUTPUT}`);
