import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Joi from 'joi';
import { queueName, safePattern, taskName } from '../src/routes/safe-pattern';

describe('safePattern', () => {
  it('accepts the names used in the README and the tests', () => {
    const schema = Joi.object({
      queue: Joi.string().custom(queueName),
      taskName: Joi.string().custom(taskName),
    });
    for (const [queue, task] of [
      ['testQueue', 'sendWelcomeEmail'],
      ['reports', 'sales'],
      ['idle', 't'],
      ['my-queue_2', 'report.v2:daily'],
    ]) {
      assert.equal(schema.validate({ queue, taskName: task }).error, undefined, `${queue} / ${task}`);
    }
  });

  it('rejects values outside the allowlist with a message that does not contain them', () => {
    const schema = Joi.string().custom(taskName);
    for (const value of ['a b', 'x\ny', '<script>', 'café', '-leading', 'x'.repeat(101)]) {
      const { error } = schema.validate(value);
      assert.ok(error, JSON.stringify(value));
      assert.ok(!error.message.includes(value), error.message);
    }
  });

  it('fails closed when the pattern times out', () => {
    // Catastrophic backtracking: without a time limit this would block for hours.
    const schema = Joi.string().custom(safePattern('(a+)+', 'is invalid', 100));
    const started = Date.now();
    const { error } = schema.validate(`${'a'.repeat(40)}!`);
    assert.match(error!.message, /could not be validated/);
    assert.ok(Date.now() - started < 2000, 'the validation was not cut off');
  });
});
