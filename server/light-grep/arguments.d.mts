export interface SearchPlan {
  base: string;
  only: string | null;
  numbered: boolean;
  context: boolean;
}
export function searchPlan(
  tool: string,
  args: string[],
  situation: { cwd: string; stdin: boolean; env?: Readonly<Record<string, string | undefined>> },
): SearchPlan | null;
export interface SearchSyntax {
  flags: string;
  values: string;
  digits: boolean;
  longFlags: Set<string>;
  longValues: Set<string>;
}
export const GREP: SearchSyntax;
export const RG: SearchSyntax;
export const GIT_GREP: SearchSyntax;
