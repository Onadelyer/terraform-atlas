import type { Command, Inspection, Scene } from "../core/session.ts";
import type { Commit } from "./git.ts";

/** "work" is the working copy, "empty" is the state before the first commit. */
export type Version = "work" | "empty" | (string & {});

export interface Compare { commits: Commit[]; from?: Version; to: Version; plan?: string }

export type ToView =
  | { type: "scene"; scene: Scene; compare: Compare; name: string }
  | { type: "file"; active?: string; direct: string[]; indirect: string[] }
  | { type: "code"; id: string; code: Inspection }
  | { type: "busy" }
  | { type: "error"; text: string };

export type FromView =
  | { type: "ready" }
  | { type: "command"; command: Command }
  | { type: "compare"; from?: Version; to: Version }
  | { type: "clearPlan" }
  | { type: "inspect"; id: string }
  | { type: "open"; file: string; line: number };
