import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SteeringTransitionRegistry } from '../src/steering-transition.js';

describe('SteeringTransitionRegistry', () => {
  afterEach(() => vi.useRealTimers());

  it('suppresses old-turn output while steer acknowledgement is pending', () => {
    const registry = new SteeringTransitionRegistry();
    registry.mark('web:chat');

    expect(registry.shouldSuppressOutput('web:chat')).toBe(true);
    expect(registry.shouldSuppressOutput('web:chat', 'old-turn')).toBe(true);
  });

  it('keeps the interrupted turn suppressed but allows the steered turn', () => {
    const registry = new SteeringTransitionRegistry();
    registry.mark('web:chat');

    expect(registry.resolveInterrupted('web:chat', 'old-turn')).toBe(true);
    expect(registry.shouldSuppressOutput('web:chat', 'old-turn')).toBe(true);
    expect(registry.shouldSuppressOutput('web:chat', 'new-turn')).toBe(false);
    expect(registry.resolveInterrupted('web:chat', 'old-turn')).toBe(false);
  });

  it('does not treat an explicit stop as a steer', () => {
    const registry = new SteeringTransitionRegistry();

    expect(registry.resolveInterrupted('web:chat', 'old-turn')).toBe(false);
    expect(registry.shouldSuppressOutput('web:chat', 'old-turn')).toBe(false);
  });

  it('releases an unacknowledged steer once the superseded runner has exited', () => {
    // BUG-05 (15:15 smoke): the runner was closed instead of interrupted, so
    // `interrupted` never came; the replay's answer was then suppressed until
    // the TTL. A dead runner cannot deliver a buffered final, so release.
    const registry = new SteeringTransitionRegistry();
    registry.mark('web:chat');

    registry.releaseAfterRunnerExit('web:chat');

    expect(registry.shouldSuppressOutput('web:chat', 'old-turn')).toBe(false);
    expect(registry.shouldSuppressOutput('web:chat')).toBe(false);
  });

  it('keeps the acknowledged interrupted-turn guard after runner exit', () => {
    const registry = new SteeringTransitionRegistry();
    registry.mark('web:chat');
    registry.resolveInterrupted('web:chat', 'old-turn');

    registry.releaseAfterRunnerExit('web:chat');

    expect(registry.shouldSuppressOutput('web:chat', 'old-turn')).toBe(true);
    expect(registry.shouldSuppressOutput('web:chat', 'new-turn')).toBe(false);
  });

  it('is wired after both host conversation runAgent calls', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/index.ts'),
      'utf8',
    );
    expect(source).toMatch(
      /output = await runAgent\([\s\S]*?\n {4}\);\n {2}\} finally \{\n {4}runEnded = true;\n {4}steeringTransitions\.releaseAfterRunnerExit\(chatJid\);/,
    );
    expect(source).toMatch(
      /const runnerOutcome = await runAgent\([\s\S]*?\n {4}\);\n {4}steeringTransitions\.releaseAfterRunnerExit\(virtualChatJid\);/,
    );
  });

  it('expires abandoned transition state', () => {
    vi.useFakeTimers();
    const registry = new SteeringTransitionRegistry(1_000);
    registry.mark('web:chat');

    vi.advanceTimersByTime(1_001);

    expect(registry.shouldSuppressOutput('web:chat', 'old-turn')).toBe(false);
  });
});
