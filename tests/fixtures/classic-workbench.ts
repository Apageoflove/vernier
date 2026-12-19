import { main } from '../../src/cli.ts';

// The classic task API and UI run with the optional chat service absent.
await main(process.argv.slice(2), async () => undefined);
