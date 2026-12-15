/** Server-side logger. Never import it from client components ('use client'), middleware or edge routes. */
import pino from 'pino';

export const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
