import { buildApp } from './app.js';
import { registerCoreModules } from './modules/index.js';

async function start(): Promise<void> {
  const instance = await buildApp({ registerCoreModules });

  if (instance.redis && instance.redis.status === 'wait') {
    await instance.redis.connect().catch((err) => {
      instance.app.log.warn({ err }, 'Redis unavailable on startup; /ready will report degraded');
    });
  }

  await instance.app.listen({
    port: instance.env.API_PORT,
    host: instance.env.API_HOST,
  });

  const shutdown = async (signal: string) => {
    instance.app.log.info({ signal }, 'Graceful shutdown initiated');
    await instance.close();
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

start().catch((err) => {
  console.error('QueueOS API failed to start:', err);
  process.exit(1);
});
