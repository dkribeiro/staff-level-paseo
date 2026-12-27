import type { SearchPlan } from "./arguments.mjs";

export const SHELL_NOTICE: string;
export const TOOL_NOTICE: string;
export function fileLine(name: string, file: string, count: number, unit?: string): string;
export function summarize(text: string, plan: SearchPlan, notice: string): string;
