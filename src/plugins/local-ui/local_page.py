"""Render a single user-selected document in a disposable Chromium profile."""
import base64
import json
from transport import SubmissionBlocked
import os
from contextlib import ExitStack
from pathlib import Path
from playwright.sync_api import sync_playwright


class LocalPage:
    url = 'http://127.0.0.1/document'

    def __init__(self, document, executable=None):
        if isinstance(document, bytes):
            html = document
        else:
            path = Path(document)
            if path.suffix.lower() not in ('.html', '.htm') or path.stat().st_size > 2_000_000:
                raise ValueError('Choose an HTML document under 2 MB')
            html = path.read_bytes()
        if len(html) > 2_000_000:
            raise ValueError('Choose an HTML document under 2 MB')
        with ExitStack() as stack:
            driver = stack.enter_context(sync_playwright())
            browser = driver.chromium.launch(executable_path=executable, chromium_sandbox=True,
                args=['--disable-background-networking', '--disable-breakpad', '--disable-component-update',
                      '--disable-domain-reliability', '--no-pings', '--disable-sync', '--metrics-recording-only',
                      '--proxy-server=http://127.0.0.1:0', '--proxy-bypass-list=<-loopback>'],
                env={k: os.environ[k] for k in ('SYSTEMROOT','SystemRoot','WINDIR','TEMP','TMP','TMPDIR',
                     'PATH','HOME','XDG_CACHE_HOME','PLAYWRIGHT_BROWSERS_PATH') if k in os.environ})
            stack.callback(browser.close)
            context = browser.new_context(java_script_enabled=False, service_workers='block',
                accept_downloads=False, viewport={'width': 960, 'height': 640})
            context.route('**/*', lambda route: route.abort())
            self.page = context.new_page()
            self.page.route(self.url, lambda route: route.fulfill(body=html, content_type='text/html; charset=utf-8',
                headers={'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; frame-src 'none'; base-uri 'none'; sandbox"}), times=1)
            self.page.goto(self.url, timeout=5000)
            self.page.set_default_timeout(1500)
            self.stack = stack.pop_all()

    def call(self, name, args):
        if self.page.url != self.url:
            raise ValueError('Document closed or navigated')
        if name == 'page_snapshot':
            return {'type': 'text', 'text': self.page.locator('body').aria_snapshot()[:16000]}
        if name == 'page_screenshot':
            data = self.page.screenshot(type='jpeg', quality=65, timeout=3000)
            return {'type': 'image', 'mimeType': 'image/jpeg', 'data': base64.b64encode(data).decode('ascii')}
        locator = self.page.get_by_role(args['role'], name=args['label'], exact=True)
        if name == 'page_fill':
            locator.fill(args['text'])
            status = 'draft_filled'
        else:
            if locator.evaluate("""element => {
                const control = element.closest('button, input, label');
                const target = control?.localName === 'label' ? control.control : control;
                return !!target?.form && ['submit', 'image'].includes(target.type);
            }"""):
                raise SubmissionBlocked('Local page policy blocks form submission')
            locator.click()
            status = 'control_clicked'
        return {'type': 'text', 'text': json.dumps({'status': status, 'submission': 'not_started'})}

    def close(self):
        self.stack.close()


if __name__ == '__main__':
    import sys
    page = LocalPage(sys.stdin.buffer.read(2_000_001), sys.argv[1] if len(sys.argv) > 1 else None)
    try:
        sys.stdout.write(page.call('page_screenshot', {})['data'])
    finally:
        page.close()
