import { resolve } from "node:path"
import { startTui } from "./src/tui/app.ts"

const projectDirArg = process.argv[2]
const projectDir = projectDirArg ? resolve(projectDirArg) : process.cwd()

startTui({ projectDir }).catch((error) => {
  console.error("Failed to start Talice Gaffer TUI:", error)
  process.exit(1)
})
