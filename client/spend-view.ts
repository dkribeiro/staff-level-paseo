// What the token usage breakdown says about calls and time.
import { compact } from "../shared/format.ts";
import type { AgentRow, SpendReport, ToolRow } from "../shared/spend.ts";
import { modelName } from "../shared/model-name.ts";
import type { ProviderEntry } from "../shared/usage.ts";

const SECOND_MS = 1_000;
const MINUTE_S = 60;
const HOUR_S = 60 * MINUTE_S;

function twoUnits(large: number, largeUnit: string, small: number, smallUnit: string): string {
  return small > 0 ? `${large}${largeUnit} ${small}${smallUnit}` : `${large}${largeUnit}`;
}

export function durationText(ms: number): string {
  if (ms < SECOND_MS) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / SECOND_MS);
  if (seconds < MINUTE_S) return `${(ms / SECOND_MS).toFixed(1)}s`;
  if (seconds < HOUR_S) return twoUnits(Math.floor(seconds / MINUTE_S), "m", seconds % MINUTE_S, "s");
  const minutes = Math.round(seconds / MINUTE_S);
  return twoUnits(Math.floor(minutes / 60), "h", minutes % 60, "m");
}

function counted(count: number, thing: string): string {
  return `${compact(count)} ${thing}${count === 1 ? "" : "s"}`;
}

function failedText(failed: number): string {
  return failed > 0 ? `${compact(failed)} failed` : "";
}

function joined(parts: string[]): string {
  return parts.filter(Boolean).join(" · ");
}

export function callsText({ calls, failed, medianMs }: ToolRow): string {
  return joined([compact(calls), failedText(failed), medianMs === null ? "" : durationText(medianMs)]);
}

export function activityText({ toolCalls, failedCalls, turns, turnMs, medianTurnMs }: SpendReport["activity"]): string {
  const times = turnMs === null || medianTurnMs === null
    ? "no times recorded"
    : `${durationText(turnMs)} in all, ${durationText(medianTurnMs)} in the middle`;
  return joined([
    counted(toolCalls, "tool call"),
    failedText(failedCalls),
    turns === 0 ? "no turn times recorded" : `${counted(turns, "turn")}, ${times}`,
  ]);
}

export function agentActivityText({ toolCalls, failedCalls, turns, turnMs }: Pick<AgentRow, "toolCalls" | "failedCalls" | "turns" | "turnMs">): string {
  return joined([
    toolCalls > 0 ? counted(toolCalls, "tool call") : "",
    failedText(failedCalls),
    turns === 0 ? "" : counted(turns, "turn") + (turnMs === null ? "" : `, ${durationText(turnMs)}`),
  ]);
}

export interface Check {
  text: string;
  failed: boolean;
}

/** The state of the counting. Its details help only when something failed. */
export function checkText({ status, problem, scannedFiles, totalFiles, lastCheck }: Pick<SpendReport, "status" | "problem" | "scannedFiles" | "totalFiles" | "lastCheck">): Check {
  const last = lastCheck ? `Last check ${new Date(lastCheck.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
  if (problem !== null) return { text: [problem, last].filter(Boolean).join(". "), failed: true };
  if (status === "scanning") {
    const known = lastCheck
      ? "The totals are complete up to the previous check."
      : "This is the first check since the plugin started, so the totals can be too low.";
    return { text: `Checking sources for new usage: ${scannedFiles} of ${totalFiles}. ${known}`, failed: false };
  }
  if (!lastCheck || lastCheck.failed === 0) return { text: last, failed: false };
  const { files, failed, changedFiles, bytes, calls, ms } = lastCheck;
  const details = `${counted(files, "source")}, ${changedFiles} changed, ${(bytes / 1e6).toFixed(1)} MB read, ${counted(calls, "model call")} added, ${durationText(ms)}`;
  return {
    text: `${last}: ${counted(failed, "source")} could not be read, so the totals can be too low. The daemon log has the cause. ${details}.`,
    failed: true,
  };
}

/** `since` is the first day with such an event, in UTC as the days above the note. */
export function pacingNote(since: string | null): string {
  const recorded = since === null ? "while this plugin runs" : `from ${since}`;
  return `Limit stops, guard pauses, agent compacts and handoffs are recorded ${recorded}. Compactions and heartbeats come from the transcripts, so they have history; heartbeats include pauses and other scheduled wake-ups. Days are UTC.`;
}

/** Paseo makes a title from the first 60 characters of a prompt, and does not say that it cut it. */
const PASEO_TITLE_LENGTH = 60;

export function titleText(title: string): string {
  return title.length === PASEO_TITLE_LENGTH ? `${title.replace(/\s+\S*$/, "")}…` : title;
}

const MODEL_SEPARATOR = " · ";

/** A subagent call is listed as its type and, when that is known, its model. */
export function subagentName(entries: readonly ProviderEntry[], name: string): string {
  const separator = name.lastIndexOf(MODEL_SEPARATOR);
  if (separator === -1) return name;
  const model = separator + MODEL_SEPARATOR.length;
  return name.slice(0, model) + modelName(entries, name.slice(model));
}
