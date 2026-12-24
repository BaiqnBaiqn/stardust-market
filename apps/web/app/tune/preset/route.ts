import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanPreset, TUNE_ALLOWED } from '@/lib/tune';

export const dynamic = 'force-dynamic';

/** Serves a saved look from design/presets/look to the tuning panel. Development only. */
export async function GET(req: Request): Promise<Response> {
  const name = new URL(req.url).searchParams.get('name') ?? '';
  if (!TUNE_ALLOWED || !/^[a-z0-9-]+$/.test(name)) return new Response(null, { status: 404 });
  try {
    const file = path.join(process.cwd(), '..', '..', 'design', 'presets', 'look', `${name}.json`);
    return Response.json(cleanPreset(JSON.parse(await readFile(file, 'utf8'))), { headers: { 'cache-control': 'no-store' } });
  } catch {
    return new Response(null, { status: 404 });
  }
}
