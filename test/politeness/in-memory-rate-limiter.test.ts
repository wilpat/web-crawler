import { InMemoryRateLimiter } from '../../src/politeness/in-memory-rate-limiter.ts';
import { TestClock } from '../queue/fakes.ts';
import { describeRateLimiter } from './rate-limiter-contract.ts';

describeRateLimiter('InMemoryRateLimiter', async () => {
  const clock = new TestClock();
  return {
    limiter: new InMemoryRateLimiter(clock),
    clock,
    dispose: async () => {},
  };
});
