import { assertEquals, assertNotEquals } from "jsr:@std/assert@1";
import { MAX_BYTES, MAX_FILES, pathProblem, validateChanges } from "./changes.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const file = (path: string, extra: Record<string, unknown> = {}) => ({
  path,
  mode: "100644",
  content_base64: btoa("x"),
  ...extra,
});

Deno.test("accepts a normal change set, including deletions and executables", () => {
  assertEquals(
    validateChanges({
      base_sha: SHA,
      files: [file("src/a.js"), file("bin/run", { mode: "100755" }), file("old.txt", { content_base64: null })],
    }),
    null,
  );
  assertEquals(validateChanges({ base_sha: SHA, files: [] }), null);
});

Deno.test("rejects bad base_sha", () => {
  for (const base_sha of [undefined, "abc", SHA.toUpperCase(), SHA + "0"]) {
    assertNotEquals(validateChanges({ base_sha, files: [] }), null, String(base_sha));
  }
});

Deno.test("rejects non-objects and missing files", () => {
  assertNotEquals(validateChanges(null), null);
  assertNotEquals(validateChanges({ base_sha: SHA }), null);
});

Deno.test("rejects unsafe paths", () => {
  for (
    const p of [
      "/etc/passwd",
      "../x",
      "a/../../x",
      ".git/config",
      "sub/.git/hooks/pre-commit",
      ".github/workflows/ci.yml",
      "a//b",
      "./a",
      "C:/x",
      "a\\b",
      "",
    ]
  ) {
    assertNotEquals(pathProblem(p), null, p);
  }
  assertEquals(pathProblem(".github/ISSUE_TEMPLATE/x.yml"), null);
  assertEquals(pathProblem("docs/.gitignore"), null);
});

Deno.test("rejects bad modes, bad content and duplicates", () => {
  assertNotEquals(validateChanges({ base_sha: SHA, files: [file("a", { mode: "120000" })] }), null);
  assertNotEquals(validateChanges({ base_sha: SHA, files: [file("a", { content_base64: 5 })] }), null);
  assertNotEquals(validateChanges({ base_sha: SHA, files: [file("a", { content_base64: "not base64!" })] }), null);
  assertNotEquals(validateChanges({ base_sha: SHA, files: [file("a"), file("a")] }), null);
});

Deno.test("enforces the file count limit", () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => file(`f${i}`));
  assertEquals(validateChanges({ base_sha: SHA, files: files(MAX_FILES) }), null);
  assertNotEquals(validateChanges({ base_sha: SHA, files: files(MAX_FILES + 1) }), null);
});

Deno.test("enforces the decoded size limit", () => {
  const b64 = (bytes: number) => "A".repeat(Math.ceil(bytes / 3) * 4);
  assertEquals(validateChanges({ base_sha: SHA, files: [file("a", { content_base64: b64(MAX_BYTES - 3) })] }), null);
  assertNotEquals(
    validateChanges({ base_sha: SHA, files: [file("a", { content_base64: b64(MAX_BYTES + 3) })] }),
    null,
  );
});
