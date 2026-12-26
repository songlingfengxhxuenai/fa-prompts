import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const cwd = fileURLToPath(new URL(".", import.meta.url))
const local = join(process.env.LOCALAPPDATA || "", "nsh", "bin", "nsh.exe")
const nsh = process.env.NSH_BIN || (existsSync(local) ? local : "nsh")
const commands = {
  start: ["package", "app", "--target", "windows", "-o", "dist", "--run"],
  build: ["package", "app", "--target", "windows", "-o", "dist"],
  test: ["test", "app"],
  check: ["check", "app"],
}
const action = process.argv[2] || "start"
if (!Object.hasOwn(commands, action)) throw Error("Expected start, build, test or check")
const version = spawnSync(nsh, ["--version"], { cwd, encoding: "utf8" })
if (!/^nsh 0\.11\.1\b/.test(version.stdout || "")) {
  throw Error("Install nsh 0.11.1 or set NSH_BIN to its executable path")
}
const result = spawnSync(nsh, commands[action], { cwd, stdio: "inherit" })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
