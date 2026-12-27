import { programsIn } from "./spend-programs.ts";
import type { ToolCall } from "./transcripts.ts";

/** A command line whose program is not known. */
export const UNCLASSIFIED = "(unclassified)";

export interface RanBy {
  /** The names a call counts under: the `_tools/` scripts it ran, else the harness's own tool. */
  tools: string[];
  /** The programs in its command line, when it ran no script. */
  commands: string[];
  /** Whether the call's duration and outcome are those of its one tool or program, and not of a chain. */
  toolAlone: boolean;
  commandAlone: boolean;
}

export function ranBy({ tool, command }: ToolCall): RanBy {
  if (tool === null) return { tools: [], commands: [], toolAlone: false, commandAlone: false };
  if (command === null) return { tools: [tool], commands: [], toolAlone: true, commandAlone: false };
  const { scripts, programs } = programsIn(command);
  if (scripts.length > 0) {
    return { tools: scripts, commands: [], toolAlone: scripts.length === 1 && programs.length === 0, commandAlone: false };
  }
  return {
    tools: [tool],
    commands: programs.length > 0 ? programs : [UNCLASSIFIED],
    toolAlone: true,
    commandAlone: programs.length <= 1,
  };
}
