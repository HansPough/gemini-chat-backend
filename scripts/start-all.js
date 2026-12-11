const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const noWhisper = process.argv.includes('--no-whisper');
const children = [];
let stopping = false;

function startNode(file) {
  const child = spawn(process.execPath, [file], {
    cwd: root,
    stdio: 'inherit',
  });
  children.push(child);
  return child;
}

function findPython() {
  const environments = [
    path.join(root, 'venv', 'Scripts', 'python.exe'),
    path.join(root, 'venv312', 'Scripts', 'python.exe'),
    path.join(root, '.venv', 'Scripts', 'python.exe'),
  ];

  for (const executable of environments) {
    if (fs.existsSync(executable)) {
      const result = spawnSync(executable, ['-c', 'import sys; print(sys.version_info[:2])'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (!result.error && result.status === 0) {
        if (result.stdout.includes('(3, 12)')) {
          return { command: executable, args: ['whisper_server.py'] };
        }
      }
    }
  }

  if (process.platform === 'win32') {
    const py = spawnSync('py', ['-3.12', '--version'], { stdio: 'ignore' });
    if (!py.error && py.status === 0) {
      return { command: 'py', args: ['-3.12', 'whisper_server.py'] };
    }
  }

  return null;
}

function stopAll(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(exitCode);
}

console.log('Starting Gemini chat backend...');
startNode('ai-service.js');
startNode('server.js');

if (!noWhisper) {
  const python = findPython();
  if (python) {
    const whisper = spawn(python.command, python.args, {
      cwd: root,
      stdio: 'inherit',
    });
    children.push(whisper);
    whisper.on('error', () => {
      console.error('Could not start Whisper.');
      stopAll(1);
    });
  } else {
    console.warn(
      'Whisper was not started: use Python 3.12 and install requirements.txt.',
    );
  }
}

for (const child of children) {
  child.on('exit', (code, signal) => {
    if (stopping) return;
    if (signal !== 'SIGTERM' && signal !== 'SIGINT') {
      console.error(`A service exited unexpectedly (code ${code ?? 'unknown'}).`);
      stopAll(code || 1);
    }
  });
}

process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
