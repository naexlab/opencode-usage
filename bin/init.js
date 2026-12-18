#!/usr/bin/env node
// Thin wrapper so `npx github:naexlab/opencode-usage` (or the published npm
// package) runs the same installer as the curl one-liner.
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "install.sh")
const result = spawnSync("bash", [script, ...process.argv.slice(2)], { stdio: "inherit" })
process.exit(result.status ?? 1)
