"""Starts a throwaway Light Table server with temporary folders, runs the browser tests, stops it."""
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PORT = int(os.environ.get('LT_PORT', '4410'))


def main():
    if not os.path.exists(os.path.join(ROOT, 'test', 'samples', 'harbour-4000x3000.jpg')):
        subprocess.run(['node', os.path.join(ROOT, 'test', 'make-samples.js')], check=True)
    tmp = tempfile.mkdtemp(prefix='lt-e2e-')
    env = dict(os.environ, PORT=str(PORT), OUTPUT_DIR=os.path.join(tmp, 'output'), DATA_DIR=os.path.join(tmp, 'data'),
               WORKSPACE_DIR=os.path.join(tmp, 'workspace'), MAX_FILE_MB='3')
    server = subprocess.Popen(['node', os.path.join(ROOT, 'server.js')], cwd=ROOT, env=env)
    try:
        for _ in range(60):
            try:
                urllib.request.urlopen(f'http://localhost:{PORT}/api/state', timeout=1)
                break
            except Exception:  # noqa: BLE001 - server still starting
                time.sleep(0.25)
        else:
            raise SystemExit('Server did not start')
        child_env = dict(os.environ, LT_URL=f'http://localhost:{PORT}', LT_SHOTS=os.environ.get('LT_SHOTS', os.path.join(tmp, 'shots')))
        code = subprocess.call([sys.executable, os.path.join(ROOT, 'test', 'e2e', 'test_ui.py')], env=child_env)
    finally:
        server.terminate()
        server.wait(timeout=10)
        if not os.environ.get('LT_KEEP'):
            shutil.rmtree(tmp, ignore_errors=True)
    sys.exit(code)


if __name__ == '__main__':
    main()
