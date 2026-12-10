// changes.json (plan 4.6): what the donor CLI uploads to Storage after a run.

export type FileMode = "100644" | "100755";

export interface FileChange {
  path: string;
  mode: FileMode;
  /** base64 file content, or null when the file was deleted */
  content_base64: string | null;
}

export interface Changes {
  base_sha: string;
  files: FileChange[];
}

export const MAX_FILES = 100;
export const MAX_BYTES = 2 * 1024 * 1024;
/** base64 inflates by 4/3, plus JSON overhead; anything past this is rejected before parsing. */
export const MAX_RAW_BYTES = Math.ceil(MAX_BYTES * 1.5);

const SHA_RE = /^[0-9a-f]{40}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Returns why a path is unsafe to commit, or null if it is fine. */
export function pathProblem(path: unknown): string | null {
  if (typeof path !== "string" || path.length === 0) return "File path is missing.";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.includes("\\")) {
    return `Refusing absolute or non-POSIX path: ${path}`;
  }
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    return `Refusing path with empty, '.' or '..' segments: ${path}`;
  }
  if (parts.some((p) => p === ".git")) return `Refusing path inside .git: ${path}`;
  if (path.startsWith(".github/workflows/")) return `Changes to CI workflows are not allowed: ${path}`;
  return null;
}

/** Decoded size of a base64 string, without decoding it. */
function decodedSize(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

/** Validates an untrusted change set. Returns a human-readable problem, or null if valid. */
export function validateChanges(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return "changes.json is not an object.";
  const c = input as Record<string, unknown>;
  if (typeof c.base_sha !== "string" || !SHA_RE.test(c.base_sha)) {
    return "base_sha must be a 40-character lowercase hex commit SHA.";
  }
  if (!Array.isArray(c.files)) return "files must be an array.";
  if (c.files.length > MAX_FILES) return `Too many files changed (${c.files.length} > ${MAX_FILES}).`;

  const seen = new Set<string>();
  let bytes = 0;
  for (const raw of c.files) {
    if (typeof raw !== "object" || raw === null) return "Each file entry must be an object.";
    const f = raw as Record<string, unknown>;
    const problem = pathProblem(f.path);
    if (problem) return problem;
    const path = f.path as string;
    if (seen.has(path)) return `Duplicate file path: ${path}`;
    seen.add(path);
    if (f.mode !== "100644" && f.mode !== "100755") return `Bad file mode for ${path}.`;
    if (f.content_base64 === null) continue;
    if (typeof f.content_base64 !== "string" || !BASE64_RE.test(f.content_base64)) {
      return `content_base64 for ${path} must be base64 or null.`;
    }
    bytes += decodedSize(f.content_base64);
  }
  if (bytes > MAX_BYTES) return `Change set too large (${bytes} bytes > ${MAX_BYTES}).`;
  return null;
}
