import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRinMindPrompt } from '../lib/cognition/rin-mind.js';

test('ordinary mode keeps a short answer instead of retelling an already supplied reason', () => {
  const ordinary = buildRinMindPrompt({ dialogueInMessages: false });
  assert.match(ordinary.stableSystem, /одной живой фразы достаточно/u);
  assert.match(ordinary.stableSystem, /если объяснение уже прозвучало, не повторяй его другими словами/u);
  assert.match(ordinary.stableSystem, /исключение: пользователь сам просит пояснить/u);
  assert.match(ordinary.stableSystem, /Не отказывайся от уместного шутливого или тёплого продолжения/u);
});

test('the ordinary-mode economy change does not activate in other mode prompts', () => {
  for (const experimentStyle of ['full', 'lean']) {
    const prompt = buildRinMindPrompt({ dialogueInMessages: true, experimentStyle });
    assert.doesNotMatch(prompt.stableSystem, /одной живой фразы достаточно/u);
  }
});
