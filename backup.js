'use strict';
// Щодобова резервна копія: узгоджена копія бази + фото + журнал в один архів. Зберігає останні KEEP копій.
const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const DATA = process.env.DATA_DIR || '/data', OUT = process.env.BACKUP_DIR || '/backups';
const KEEP = +process.env.BACKUP_KEEP || 14, EVERY = (+process.env.BACKUP_HOURS || 24) * 3600e3;

function run() {
  const d = new Date(), stamp = d.toISOString().slice(0, 16).replace(/[:T]/g, '-'), tmp = path.join(OUT, '.tmp-' + stamp);
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    db.exec(`VACUUM INTO '${path.join(tmp, 'app.db').replace(/'/g, "''")}'`); db.close();
    if (fs.existsSync(path.join(DATA, 'audit.log'))) fs.copyFileSync(path.join(DATA, 'audit.log'), path.join(tmp, 'audit.log'));
    if (fs.existsSync(path.join(DATA, 'photos'))) fs.cpSync(path.join(DATA, 'photos'), path.join(tmp, 'photos'), { recursive: true });
    execFileSync('tar', ['-czf', path.join(OUT, `backup-${stamp}.tar.gz`), '-C', tmp, '.']);
    console.log('Резервна копія створена: backup-' + stamp + '.tar.gz');
  } catch (e) { console.error('Помилка резервної копії:', e.message); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  const old = fs.readdirSync(OUT).filter((f) => /^backup-.*\.tar\.gz$/.test(f)).sort().slice(0, -KEEP);
  old.forEach((f) => fs.rmSync(path.join(OUT, f)));
}
fs.mkdirSync(OUT, { recursive: true });
if (process.argv.includes('--once')) run(); else { setTimeout(function loop() { run(); setTimeout(loop, EVERY); }, 60e3); console.log('Резервні копії кожні ' + EVERY / 3600e3 + ' год, зберігається ' + KEEP); }
