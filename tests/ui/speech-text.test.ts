import { describe, expect, it } from 'vitest';
import { speakable, speechChunks } from '../../ui/src/lib/speech-text.js';

describe('speaking an agent reply', () => {
  it('drops markup, code and URLs but keeps the words', () => {
    const md = '## Status\n\n- **Signups** are up [9%](https://x.io/report).\n- See `report.csv`.\n\n```js\nconsole.log(1)\n```\nDetails at https://example.com/a?b=1 today.';
    const out = speakable(md);
    expect(out).toContain('Signups are up 9%');
    expect(out).toContain('See report.csv');
    expect(out).toContain('(code omitted)');
    expect(out).toContain('a link');
    expect(out).not.toMatch(/[#*`[\]]|https?:/);
  });

  it('splits long text into sentence chunks with a short first one', () => {
    const text = Array.from({ length: 24 }, (_, i) => `This is sentence number ${i + 1} of the reply.`).join(' ');
    const chunks = speechChunks(text);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]!.length).toBeLessThanOrEqual(160);
    expect(chunks.every((c) => c.length <= 400)).toBe(true);
    expect(chunks.join(' ')).toBe(text);
  });

  it('cuts a single run-on sentence that is too long', () => {
    const chunks = speechChunks('word '.repeat(300).trim());
    expect(chunks.every((c) => c.length <= 400)).toBe(true);
  });
});
