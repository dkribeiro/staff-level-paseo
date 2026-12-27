export function isMarkdown(path: string): boolean;
export function isMarkdownText(path: string): boolean;
export function readHead(path: string): string;
export function frontMatter(text: string): { lines: string[]; end: number } | null;
export function opening(text: string): { end: number | null; description: string | null; title?: boolean } | null;
export function whenToRead(text: string): string | null;
export function firstLine(path: string): string;
