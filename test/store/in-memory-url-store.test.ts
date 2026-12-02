import { InMemoryUrlStore } from '../../src/store/in-memory-url-store.ts';
import { describeUrlStore } from './url-store-contract.ts';

describeUrlStore('InMemoryUrlStore', async () => ({
  store: new InMemoryUrlStore(),
  dispose: async () => {},
}));
