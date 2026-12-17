import { createServer } from 'node:http';
import { env } from './config/env';
import { logger } from './config/logger';
import { prisma } from './lib/prisma';
import { redis } from './lib/redis';
import { app } from './app';
import { runGracefulShutdown } from './utils/graceful-shutdown';
import { createStartupLifecycle } from './utils/startup-lifecycle';
import { registerShutdownSignalHandlers } from './utils/shutdown-signals';

const server = createServer(app);
let closeResourcesPromise: Promise<void> | undefined;

function forceExit(): never {
  server.closeAllConnections();
  redis.disconnect();
  logger.error('Graceful shutdown could not close all resources; forcing process exit');
  process.exit(1);
}

function logCleanupErrorNames(errorNames: readonly string[]): void {
  for (const errorName of errorNames) {
    logger.error({ errorName }, 'Resource cleanup failed');
  }
}

function closeResources(timeoutMs: number): Promise<void> {
  if (!closeResourcesPromise) {
    closeResourcesPromise = (async () => {
      const result = await runGracefulShutdown({
        closeHttp: async () => {
          if (!server.listening) return;
          await new Promise<void>((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
          });
        },
        forceCloseHttp: () => {
          if (server.listening) server.close(() => undefined);
          server.closeAllConnections();
        },
        disconnectDatabase: () => prisma.$disconnect(),
        quitRedis: async () => { await redis.quit(); },
        httpTimeoutMs: env.HTTP_CLOSE_TIMEOUT_MS,
        timeoutMs,
        onTimeout: (errorNames) => {
          logCleanupErrorNames(errorNames);
          forceExit();
        },
        onFailure: (errorNames) => {
          logCleanupErrorNames(errorNames);
          forceExit();
        },
      });
      if (result.failed) process.exitCode = 1;
    })();
  }
  return closeResourcesPromise;
}

const lifecycle = createStartupLifecycle({
  connectDatabase: () => prisma.$connect(),
  connectRedis: () => redis.connect(),
  listen: () => new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(env.PORT, env.HOST);
  }),
  cleanup: closeResources,
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  onTimeout: forceExit,
});

registerShutdownSignalHandlers(process, {
  shutdown: () => lifecycle.shutdown(),
  onSignal: (signal) => logger.info({ signal }, 'Graceful shutdown started'),
  onComplete: () => logger.info('Graceful shutdown complete'),
  onError: (error: unknown) => {
      process.exitCode = 1;
      logger.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, 'Graceful shutdown failed');
  },
});

server.on('error', (error: NodeJS.ErrnoException) => {
  logger.error({ code: error.code }, 'HTTP server error');
  process.exitCode = 1;
});

void lifecycle.start().then(() => {
  if (!lifecycle.isCancelled()) {
    logger.info({ port: env.PORT, environment: env.NODE_ENV }, 'CodeSentinel API listening');
  }
}).catch((error: unknown) => {
  logger.error({ errorName: error instanceof Error ? error.name : 'UnknownError' }, 'Service startup failed');
  process.exitCode = 1;
});
