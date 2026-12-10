// Parses GitHub issue-form bodies ("### Heading\n\nvalue") into ticket fields (Tier 3).

export type TicketSize = "small" | "medium" | "large";

export interface IssueForm {
  size: TicketSize | null;
  /** "Do you already have tests?" yes → true, no → false, unanswered → null */
  hasTests: boolean | null;
  installCommand: string;
  testCommand: string;
  description: string;
  acceptance: string;
}

const NO_RESPONSE = "_No response_";

/** Splits a form body into lowercase heading → cleaned value. */
export function parseSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  const parts = body.replace(/\r\n/g, "\n").split(/^###[ \t]+/m).slice(1);
  for (const part of parts) {
    const newline = part.indexOf("\n");
    const heading = (newline === -1 ? part : part.slice(0, newline)).trim().toLowerCase();
    const value = newline === -1 ? "" : cleanValue(part.slice(newline + 1));
    sections.set(heading, value);
  }
  return sections;
}

function cleanValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === NO_RESPONSE) return "";
  const fenced = trimmed.match(/^```[\w-]*\n([\s\S]*?)\n?```$/);
  return (fenced ? fenced[1] : trimmed).trim();
}

function find(sections: Map<string, string>, keyword: string): string {
  for (const [heading, value] of sections) {
    if (heading.includes(keyword)) return value;
  }
  return "";
}

function parseSize(value: string): TicketSize | null {
  const v = value.toLowerCase();
  for (const size of ["small", "medium", "large"] as const) {
    if (v.startsWith(size) || v.includes(`${size} `) || v === size) return size;
  }
  return null;
}

function parseYesNo(value: string): boolean | null {
  const v = value.trim().toLowerCase();
  if (v.startsWith("yes")) return true;
  if (v.startsWith("no")) return false;
  return null;
}

export function parseIssueForm(body: string | null | undefined): IssueForm {
  const s = parseSections(body ?? "");
  return {
    size: parseSize(find(s, "size")),
    hasTests: parseYesNo(find(s, "already have")),
    installCommand: find(s, "install command"),
    testCommand: find(s, "test command"),
    description: find(s, "what needs doing"),
    acceptance: find(s, "acceptance"),
  };
}

/** Human-readable names of the required fields that are empty. */
export function missingFields(form: IssueForm): string[] {
  const missing: string[] = [];
  if (!form.size) missing.push("size");
  if (!form.testCommand) missing.push("test command");
  if (!form.description) missing.push("what needs doing");
  if (!form.acceptance) missing.push("acceptance criteria");
  return missing;
}
