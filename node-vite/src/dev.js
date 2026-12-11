const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const viteCli = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const viteUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';
const baseEnv = { ...process.env };
const appEnv = { ...baseEnv, PORT: baseEnv.PORT || '3001', VITE_DEV_SERVER_URL: viteUrl };
const children = [
  spawn(process.execPath, ['--watch', path.join(root, 'src/server.js')], { cwd: root, env: appEnv, stdio: 'inherit' }),
  spawn(process.execPath, [viteCli, '--host', 'localhost', '--port', '5173', '--strictPort'], { cwd: root, env: baseEnv, stdio: 'inherit' }),
];

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (!child.killed) child.kill();
  setTimeout(() => process.exit(code), 250).unref();
}

for (const child of children) {
  child.on('error', (error) => {
    process.stderr.write(`${error.message}\n`);
    stop(1);
  });
  child.on('exit', (code) => {
    if (!stopping) stop(code || 0);
  });
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
