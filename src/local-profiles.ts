import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { CuError } from './contracts.js';

export const profilePattern = /^[a-zA-Z0-9_-]{1,64}$/;
const credentialSchema = z.object({ clientId: z.string(), token: z.string().min(20).max(512) });

export async function readCredential(
  directory: string,
  profile: string,
): Promise<{ credential?: z.infer<typeof credentialSchema>; invalid: boolean }> {
  try {
    const path = join(directory, `${profile}.json`);
    const info = await lstat(path);
    if (!info.isFile() || info.size > 64 * 1024) throw new Error('Invalid credential file');
    return { credential: credentialSchema.parse(JSON.parse(await readFile(path, 'utf8'))), invalid: false };
  } catch (error) {
    return { invalid: (error as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
}

export async function profileNames(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory))
      .filter(name => name.endsWith('.json') && profilePattern.test(name.slice(0, -5)))
      .map(name => name.slice(0, -5))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new CuError('unavailable', 'Cannot read local profile names. Check the credential directory permissions.');
    return [];
  }
}
