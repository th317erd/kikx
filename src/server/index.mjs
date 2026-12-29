'use strict';

import { createConfigStore, KIKX_HOST_PATH, KIKX_PORT_PATH } from '../core/config/index.mjs';
import { createServer } from './create-server.mjs';
import { installProcessErrorPolicy } from './process-error-policy.mjs';
import { shutdownHTTPServer } from './shutdown.mjs';
import { shutdownRuntimeServices } from './runtime-shutdown.mjs';
import { runStartupMain, startupStage } from './startup.mjs';

let shuttingDown = false;
let server;

// Install the process error policy before anything else: a throw during startup
// must follow the same log-then-shutdown path as one under load. Rejections are
// logged but never terminate the server (a single stray promise must not drop
// every connected client); an uncaught exception drains and exits non-zero.
installProcessErrorPolicy({
  processRef: process,
  logger: console,
  onFatal: (error, type) => {
    if (type !== 'uncaughtException')
      return;

    console.error('Kikx shutting down after uncaughtException:', error);
    shutdown('uncaughtException', 1)
      .catch((shutdownError) => console.error('Kikx shutdown failed after uncaughtException:', shutdownError))
      .finally(() => process.exit(1));
  },
});

// Register handlers before `main()` runs so a signal during startup cannot kill
// the process before shutdown wiring exists. `shutdown()` is a no-op until the
// server is assigned.
for (let signal of [ 'SIGINT', 'SIGTERM' ]) {
  // Plugins close their own resources before the process goes away.
  process.on(signal, () => {
    shutdown(signal).catch((error) => {
      console.error(`Kikx shutdown failed after ${signal}:`, error);
      process.exit(1);
    });
  });
}

async function main() {
  let config = await startupStage('createConfigStore', () => createConfigStore({}));
  let host = await startupStage('read config', async () => await config.get(KIKX_HOST_PATH) || '127.0.0.1');
  let port = await startupStage('read config', async () => Number.parseInt(await config.get(KIKX_PORT_PATH) || '3000', 10));
  server = await startupStage('createServer', () => createServer({ config }));

  // Wait for the best-effort auth bootstrap so the first-run admin magic link is
  // logged before the port opens (it never rejects; failures are swallowed).
  await startupStage('auth bootstrap', () => server.kikxContext?.get?.('authBootstrapPromise'));

  await startupStage('listen', () => new Promise((resolve, reject) => {
    let onError = (error) => {
      server.off?.('error', onError);
      reject(error);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off?.('error', onError);
      console.log(`Kikx listening on http://${host}:${port}`);
      resolve();
    });
  }));
}

await runStartupMain({
  main,
  logger: console,
  shutdown,
  exit: (code) => process.exit(code),
});

async function shutdown(signal, exitCode = 0) {

  if (shuttingDown || !server)
    return;

  shuttingDown = true;
  await shutdownRuntimeServices(server);
  let result = await shutdownHTTPServer(server);

  if (result.error) {
    console.error(`Kikx shutdown failed after ${signal}:`, result.error);
    process.exit(1);
  }

  if (result.timedOut) {
    console.error(`Kikx shutdown timed out after ${signal}`);
    process.exit(1);
  }

  process.exit(exitCode);
}
