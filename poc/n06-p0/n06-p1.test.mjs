import assert from 'node:assert/strict';
import test from 'node:test';
import { compileElicitationForm } from '../../src/elicitation.mjs';

test('a public synthetic checkpoint uses the existing form validator', () => {
  const form = compileElicitationForm({
    type: 'object',
    properties: {
      checkpoint: { type: 'string', enum: ['N06-FIXTURE-CHECKPOINT'] },
    },
    required: ['checkpoint'],
  });
  assert.ok(form);
  assert.equal(form.validate({ checkpoint: 'N06-FIXTURE-CHECKPOINT' }), true);
  assert.equal(form.validate({ checkpoint: 'UNKNOWN' }), false);
  assert.equal(form.validate({}), false);
});
