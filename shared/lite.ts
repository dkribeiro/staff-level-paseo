export const LITE_TITLE_PREFIX = "lite:";

export function isLiteTitle(title: string | null | undefined): boolean {
  return title?.startsWith(LITE_TITLE_PREFIX) ?? false;
}
