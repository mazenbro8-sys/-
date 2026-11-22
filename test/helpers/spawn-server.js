import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Spawn src/server.js bound to an OS-assigned ephemeral port (PORT=0),
 * extract the actual bound port from stdout, wait until /api/zones responds 200,
 * and return { proc, port, base, wsBase, stop }.
 */
export async function spawnTestServer({
  env = {},
  timeoutMs = 15_000,
  command = process.execPath,
} = {}) {
  const proc = spawn(command, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...env,
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let detectedPort = null;
  let exited = false;
  let exitInfo = null;

  proc.once('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
  });

  const portPromise = new Promise((resolve, reject) => {
    proc.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/http:\/\/localhost:(\d+)/);
      if (m && detectedPort == null) {
        detectedPort = Number(m[1]);
        resolve(detectedPort);
      }
    });
    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    proc.once('error', reject);
    proc.once('exit', (code, signal) => {
      if (detectedPort == null) {
        reject(new Error(`Test server exited early (code=${code}, signal=${signal}): ${stderr || stdout}`));
      }
    });
  });

  const stop = async () => {
    if (!proc || proc.killed || exited) return;
    const done = new Promise((resolve) => proc.once('exit', resolve));
    proc.kill();
    await Promise.race([done, sleep(2000)]);
  };

  try {
    const port = await Promise.race([
      portPromise,
      (async () => {
        await sleep(timeoutMs);
        throw new Error(`Timed out waiting for server port after ${timeoutMs}ms. stdout=${stdout} stderr=${stderr}`);
      })(),
    ]);
    const base = `http://127.0.0.1:${port}/api`;
    const wsBase = `ws://127.0.0.1:${port}/ws`;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (exited) {
        throw new Error(`Test server exited before ready (code=${exitInfo?.code}): ${stderr}`);
      }
      try {
        const r = await fetch(`${base}/zones`);
        if (r.ok) {
          return { proc, port, base, wsBase, stop };
        }
      } catch {}
      await sleep(50);
    }
    throw new Error(`Test server on port ${port} failed /api/zones readiness: ${stderr}`);
  } catch (err) {
    await stop();
    throw err;
  }
}
