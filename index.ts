import { startTui } from "./src/tui/app.ts"

startTui().catch((error) => {
  console.error("Failed to start Talice Gaffer TUI:", error)
  process.exit(1)
})
