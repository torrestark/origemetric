import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SqlExecutor } from './executor.ts';
// Local SQLite bootstrap. D1 uses Wrangler's own migration ledger.
export async function migrateSqlite(db: SqlExecutor) {
 await db.run('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)');
 for (const name of (await readdir('migrations')).filter(n=>n.endsWith('.sql')).sort()) {
  if(await db.get('SELECT name FROM schema_migrations WHERE name=?',[name]))continue;
  const sql=await readFile(join('migrations',name),'utf8');
  try { await db.execScript("BEGIN;\n"+sql+"\nINSERT INTO schema_migrations(name) VALUES ('"+name.replaceAll("'","''")+"');\nCOMMIT;"); }
  catch(error) {await db.execScript('ROLLBACK;');throw error;}
 }
}
