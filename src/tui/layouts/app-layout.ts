import { BoxRenderable, type CliRenderer } from "@opentui/core";
import { theme } from "../theme.ts";

export interface AppLayout {
  root: BoxRenderable;
  mainArea: BoxRenderable;
  sidebar: BoxRenderable;
}

/** Horizontal split: main area (60%) | sidebar (40%). The caller mounts `root`. */
export function createAppLayout(renderer: CliRenderer): AppLayout {
  const root = new BoxRenderable(renderer, {
    id: "root",
    width: "100%",
    height: "100%",
    flexDirection: "row",
    padding: 1,
    gap: 1,
    backgroundColor: theme.bg,
  });

  const mainArea = new BoxRenderable(renderer, {
    id: "main-area",
    width: "60%",
    height: "100%",
    flexDirection: "column",
    gap: 1,
  });

  const sidebar = new BoxRenderable(renderer, {
    id: "sidebar",
    width: "40%",
    height: "100%",
    flexDirection: "column",
    gap: 1,
  });

  root.add(mainArea);
  root.add(sidebar);

  return { root, mainArea, sidebar };
}
