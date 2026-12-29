#!/usr/bin/env node
/**
 * Downloads the pinned model files of dkaraush/tinyasr (GPL-3.0-or-later) and
 * checks their SHA-256. Usage: node tools/fetch-models.mjs [target-dir]
 */

import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const UPSTREAM =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0/models/"
export const FILES = [
  {
    name: "zh.tzf.gz",
    sha256: "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea",
  },
  {
    name: "silero_vad.onnx.gz",
    sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
  },
]

const dir = resolve(process.argv[2] || "models")
await mkdir(dir, { recursive: true })

for (const file of FILES) {
  const url = UPSTREAM + file.name
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  const got = createHash("sha256").update(bytes).digest("hex")
  if (got !== file.sha256) throw new Error(`${file.name}: sha256 ${got}, expected ${file.sha256}`)
  const target = resolve(dir, file.name)
  await writeFile(target, bytes)
  console.log(`${file.name}  ${bytes.length} bytes  ${got}`)
}
