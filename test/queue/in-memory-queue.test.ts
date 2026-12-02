import { InMemoryQueue } from '../../src/queue/in-memory-queue.ts';
import { TestClock } from './fakes.ts';
import { describeWorkQueue } from './queue-contract.ts';

describeWorkQueue('InMemoryQueue', async ({ maxReceives }) => {
  const clock = new TestClock();
  // A test steps this clock by hand, so the lease costs no real time and the
  // length is free. Ten keeps the numbers in a failure message short.
  const leaseMs = 10;

  return {
    queue: new InMemoryQueue<string>({ leaseMs, maxReceives, clock }),
    leaseMs,
    passTime: async (ms) => clock.advance(ms),
    dispose: async () => {},
  };
});
