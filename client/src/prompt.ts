// Builds the prompt handed to Claude Code inside the worker container.

import type { ClaimedTicket } from './types.ts';

export const BASELINE_TAIL_CHARS = 1500;
const LAST_ERROR_CHARS = 1500;

export interface PromptInput {
  ticket: Pick<
    ClaimedTicket,
    'kind' | 'title' | 'body' | 'acceptance_criteria' | 'test_command' | 'previous_attempts' | 'last_error' | 'repo_full_name'
  >;
  baselineOutput?: string;
}

const tail = (text: string, n: number): string => (text.length > n ? `…${text.slice(-n)}` : text);

function section(title: string, body: string): string {
  return `## ${title}\n\n${body.trim()}\n`;
}

function rules(kind: ClaimedTicket['kind']): string {
  const common = [
    'You have file tools only (Read, Edit, Write, Glob, Grep, LS). You cannot run commands; do not try.',
    'Make the smallest change that fully solves the ticket.',
    "Add or update tests in the project's existing style and test framework.",
    "Don't reformat or restyle code unrelated to the ticket.",
    "Don't touch CI configuration and don't add dependencies.",
    "Don't create notes, summaries, TODO files or changelogs.",
  ];
  const kindRule =
    kind === 'tests'
      ? [
          'This ticket is about tests: write tests for the current behaviour. Do not change application code.',
        ]
      : [];
  return [...kindRule, ...common].map((r) => `- ${r}`).join('\n');
}

export function buildPrompt({ ticket, baselineOutput }: PromptInput): string {
  const parts: string[] = [
    `You are volunteering on ${ticket.repo_full_name}, an open-source project run by a nonprofit. ` +
      'Your change will be proposed to them as a pull request.\n',
    section('Ticket', `### ${ticket.title}\n\n${ticket.body || '(no description)'}`),
  ];
  if (ticket.acceptance_criteria.trim()) {
    parts.push(section('Acceptance criteria', ticket.acceptance_criteria));
  }
  parts.push(
    section(
      'How your work is checked',
      `After you finish, \`${ticket.test_command}\` runs in a separate offline sandbox. ` +
        'Your change is only submitted if it passes.',
    ),
  );
  if (baselineOutput && baselineOutput.trim()) {
    parts.push(
      section(
        'Test output before your change',
        `\`\`\`\n${tail(baselineOutput.trim(), BASELINE_TAIL_CHARS)}\n\`\`\``,
      ),
    );
  }
  if (ticket.previous_attempts > 0) {
    const err = ticket.last_error ? `\n\nLast error:\n\`\`\`\n${tail(ticket.last_error, LAST_ERROR_CHARS)}\n\`\`\`` : '';
    parts.push(
      section(
        'Previous attempts',
        `This ticket has failed ${ticket.previous_attempts} time(s) before. Avoid repeating the same mistake.${err}`,
      ),
    );
  }
  parts.push(section('Rules', rules(ticket.kind)));
  parts.push(
    section(
      'Your reply',
      'When you are done, reply with a pull request description in Markdown, under 200 words. ' +
        "It's used verbatim. Describe what you changed and why. " +
        "**Don't say whether you ran the tests**: they run automatically after you finish.",
    ),
  );
  return parts.join('\n');
}
