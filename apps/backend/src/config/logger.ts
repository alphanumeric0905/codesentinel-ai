import pino from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers.x-api-key',
      'req.headers["x-api-key"]',
      'res.headers["set-cookie"]',
      '*.password',
      '*.token',
      '*.secret',
      '*.passwordHash',
      '*.tokenDigest',
      '*.sessionID',
      '*.sessionId',
      '*.csrfToken',
      '*.verificationToken',
      '*.resetToken',
      '*.smtpPassword',
    ],
    censor: '[REDACTED]',
  },
  base: { service: 'codesentinel-backend' },
  timestamp: pino.stdTimeFunctions.isoTime,
});
