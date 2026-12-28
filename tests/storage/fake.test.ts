import { FakeServer } from '../sim/fake-server.ts';
import { describeStorage } from './contract.ts';

describeStorage('the fake server', async () => {
  const server = new FakeServer();
  server.exists = false;
  return { storage: server.client(), other: server.client(), close: async () => {} };
});
