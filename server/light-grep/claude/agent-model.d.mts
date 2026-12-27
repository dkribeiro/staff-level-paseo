export function agentRefusal(
  input: { model?: unknown; subagent_type?: unknown },
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null;
