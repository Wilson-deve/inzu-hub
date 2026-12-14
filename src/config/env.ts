import { config as loadDotenv } from 'dotenv';
import { parseEnv } from './env.schema.js';

if (process.env.NODE_ENV !== 'test') {
  loadDotenv();
}

export const env = Object.freeze(parseEnv(process.env));

export type { Env } from './env.schema.js';
