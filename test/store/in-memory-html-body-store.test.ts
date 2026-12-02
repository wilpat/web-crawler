import { InMemoryHtmlBodyStore } from '../../src/store/in-memory-html-body-store.ts';
import { describeHtmlBodyStore } from './html-body-store-contract.ts';

describeHtmlBodyStore('InMemoryHtmlBodyStore', async () => ({
  store: new InMemoryHtmlBodyStore(),
  dispose: async () => {},
}));
