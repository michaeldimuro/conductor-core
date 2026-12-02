import { describe, expect, it } from 'vitest';
import { isCorrection } from '../../src/memory/corrections.js';
import { offlineComplete } from '../../src/memory/offline.js';
import { OWNER_CORRECTION_CONFIDENCE } from '../../src/memory/reflect.js';
import { createTestKernel, seedAgent, seedDept, seedOrg } from '../helpers/kernel.js';
import { makeService, say, seedRun } from './helpers.js';

describe('isCorrection: spend a reflection on a short chat turn only when the owner corrects or sets a rule', () => {
  it.each([
    'No, I want the photos to be rendered directly in the card itself, not just have various links to images.',
    'Why are you using a Composio sandbox? You and all of the engineering team should be working off of local clones of the repos.',
    'Hey Avery, I keep approving this "#22: approve individual Reddit reply", but you keep issuing the same approval.',
    'Great. You should also re-check our deals in "Price agreed" to see if they\'re still available.',
    'Update the deals dashboard. From now on, I want to see the agreed price.',
    "Don't open offers below 60% of the ask.",
    'Actually, use the staging database for this.',
    'That\'s not what I asked for.',
    'I told you to send the report on Fridays.',
    'Stop using the sandbox for builds.',
    'nope — the other repo',
  ])('flags %s', (msg) => expect(isCorrection(msg)).toBe(true));

  it.each([
    'What happened to the deal we had for https://www.facebook.com/marketplace/item/1064207469834406?',
    'Can you hire a content creator agent under Avery?',
    'What are our current marketing channels?',
    'Create a new directory on the ~/Desktop for /tokenwise and clone the repos into it.',
    'Notice the new dashboard',
    'ok',
    '',
  ])('leaves %s alone', (msg) => expect(isCorrection(msg)).toBe(false));

  it('ignores non-strings', () => {
    expect(isCorrection(null)).toBe(false);
    expect(isCorrection(undefined)).toBe(false);
  });
});

describe('reflect on a corrected chat turn', () => {
  it('keeps the owner\'s words as a firm lesson and shows them to the extraction model', async () => {
    const k = createTestKernel();
    try {
      const prompts: string[] = [];
      const mem = makeService(k, {}, { complete: async (req) => { prompts.push(req.prompt); return offlineComplete(req); } });
      const org = seedOrg(k);
      const ada = seedAgent(k, org.id, seedDept(k, org.id).id, 'Ada');
      const run = seedRun(k, org.id, ada.id, { trigger: 'chat', steps: 1 }, [say('Understood, I will put them in the card.')]);
      const msg = 'No, I want the photos rendered directly in the card itself, not as links.';
      const r = await mem.reflect(org.id, run.id, { operatorMessage: msg, correction: true });
      const lesson = r.memoriesWritten.map((id) => mem.get(org.id, id)).find((m) => m.kind === 'lesson' && m.content.includes('rendered directly in the card'));
      expect(lesson).toMatchObject({ scope: 'agent', scopeId: ada.id, confidence: OWNER_CORRECTION_CONFIDENCE, sourceRunId: run.id });
      expect(lesson!.content).toMatch(/^The owner corrected me in chat: "/);
      expect(prompts.find((p) => p.includes('memory_extraction'))).toContain('rendered directly in the card');

      // Without the correction flag the message only informs extraction.
      const run2 = seedRun(k, org.id, ada.id, { trigger: 'chat', steps: 6 }, [say('Exported.')]);
      const r2 = await mem.reflect(org.id, run2.id, { operatorMessage: 'Export the payouts report.' });
      expect(r2.memoriesWritten.map((id) => mem.get(org.id, id).content).some((c) => c.startsWith('The owner corrected me'))).toBe(false);
    } finally {
      k.dispose();
    }
  });
});
