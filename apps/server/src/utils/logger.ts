import pino from 'pino';

const isProd = process.env.NODE_ENV === 'production';

export const logger = pino({
  name: 'spotdeck-server',
  level: process.env.LOG_LEVEL ?? 'info',
  transport: isProd
    ? undefined
    : {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:standard' },
      },
  redact: {
    paths: [
      'apiKey',
      '*.apiKey',
      'REVX_API_KEY',
      '*.REVX_API_KEY',
      'privateKey',
      '*.privateKey',
      'privateKeyPath',
      '*.privateKeyPath',
      'REVX_PRIVATE_KEY_PATH',
      '*.REVX_PRIVATE_KEY_PATH',
      'REVX_PRIVATE_KEY_PASSPHRASE',
      '*.REVX_PRIVATE_KEY_PASSPHRASE',
      'passphrase',
      '*.passphrase',
      'UI_AUTH_TOKEN',
      '*.UI_AUTH_TOKEN',
      'req.headers["x-ui-token"]',
      'req.headers["x-revx-api-key"]',
      'headers["X-Revx-API-Key"]',
      'headers["x-revx-api-key"]',
      'headers["x-ui-token"]',
    ],
    remove: true,
  },
});
