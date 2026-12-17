import path from 'node:path';
import dotenv from 'dotenv';
import { parseEnvironment } from './env.schema';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export const env = parseEnvironment(process.env);
