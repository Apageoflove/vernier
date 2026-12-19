"""Run the actual browser panel and host against only the bundled sample."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory
from pathlib import Path
import subprocess
from threading import Thread
import panel

here = Path(__file__).parent.resolve()
parser = argparse.ArgumentParser()
parser.add_argument('--chromium')
options = parser.parse_args()
outcome = []
original = panel.listener

def start(available, invoke):
    server, endpoint = original(available, invoke)
    def client():
        try:
            result = subprocess.run(['node', str(here / 'smoke-client.mjs')],
                input=json.dumps(endpoint), text=True, timeout=35)
            outcome.append(result.returncode)
        finally:
            done.set()
    Thread(target=client, daemon=True).start()
    return server, endpoint

from threading import Event
done = Event()
original_check = panel.Grant.check
def check(grant):
    if done.is_set():
        grant.stop()
    original_check(grant)
panel.listener = start
panel.Grant.check = check
class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.receipts.append(self.path)
        self.send_response(204)
        self.end_headers()


with ThreadingHTTPServer(('127.0.0.1', 0), Receiver) as receiver, TemporaryDirectory() as scratch:
    receiver.receipts = []
    Thread(target=receiver.serve_forever, daemon=True).start()
    try:
        document = Path(scratch) / 'sample.html'
        document.write_text(f'''<!doctype html><form method="post" action="http://127.0.0.1:{receiver.server_port}/receipt">
            <label>Title <input name="title"></label><label><input type="checkbox">Reviewed</label>
            <button>Submit sample</button></form>''', encoding='utf8')
        panel.run(argparse.Namespace(page=str(document), desktop=False, minutes=1, chromium=options.chromium))
    finally:
        receiver.shutdown()
    assert outcome == [0], outcome
    assert receiver.receipts == [], receiver.receipts
    print('Local panel + MCP host passed; receiver POST count = 0')
