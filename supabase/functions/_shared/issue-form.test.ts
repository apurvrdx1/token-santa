import { assertEquals } from "jsr:@std/assert@1";
import { missingFields, parseIssueForm } from "./issue-form.ts";

const FULL = `### Size

Medium (a few hours)

### Do you already have tests?

Yes

### Install command

\`\`\`shell
npm ci
\`\`\`

### Test command

\`\`\`shell
npm test
\`\`\`

### What needs doing?

Add a search box to the donor list.

### Acceptance criteria

Typing filters the list.`;

Deno.test("parses a complete issue form", () => {
  assertEquals(parseIssueForm(FULL), {
    size: "medium",
    hasTests: true,
    installCommand: "npm ci",
    testCommand: "npm test",
    description: "Add a search box to the donor list.",
    acceptance: "Typing filters the list.",
  });
  assertEquals(missingFields(parseIssueForm(FULL)), []);
});

Deno.test("_No response_ is empty and missing fields are listed", () => {
  const body = FULL.replace("Medium (a few hours)", "_No response_")
    .replace("```shell\nnpm test\n```", "_No response_")
    .replace("Yes", "No");
  const form = parseIssueForm(body);
  assertEquals(form.size, null);
  assertEquals(form.testCommand, "");
  assertEquals(form.hasTests, false);
  assertEquals(missingFields(form), ["size", "test command"]);
});

Deno.test("empty or null body is all missing", () => {
  assertEquals(missingFields(parseIssueForm(null)), ["size", "test command", "what needs doing", "acceptance criteria"]);
});

Deno.test("handles CRLF line endings", () => {
  assertEquals(parseIssueForm(FULL.replace(/\n/g, "\r\n")).testCommand, "npm test");
});
