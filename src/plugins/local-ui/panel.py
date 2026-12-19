"""Launch locally in a user session. Close the panel to revoke the endpoint."""
import argparse
from concurrent.futures import Future
from contextlib import ExitStack
import json
import os
from queue import Empty, Full, Queue
import sys
from threading import Event, Thread
from time import monotonic
import tkinter as tk
from transport import listener, TOOLS


class Grant:
    def __init__(self, seconds):
        self.deadline = monotonic() + seconds
        self.stopped = Event()
        self.target = None

    def check(self):
        if self.stopped.is_set() or monotonic() >= self.deadline:
            raise ValueError('Authorization ended')

    def stop(self):
        self.stopped.set()
        self.target = None


def run(options):
    root = tk.Tk()
    root.title('执衡 · 本地 UI 授权')
    status = tk.StringVar(value='授权期间请保持此面板打开。')
    grant = Grant(options.minutes * 60)
    requests = Queue(maxsize=4)
    with ExitStack() as stack:
        stack.callback(root.destroy)
        if getattr(options, 'pick', False):
            from tkinter.filedialog import askopenfilename
            options.page = askopenfilename(parent=root, title='选择要授权的本地页面', filetypes=[('HTML', '*.html *.htm')])
            if not options.page:
                return
        if options.page:
            from local_page import LocalPage
            page = LocalPage(options.page, options.chromium)
            stack.callback(page.close)
        if options.desktop:
            def select():
                try:
                    grant.check()
                    grant.target = None
                    grant.target = pick()
                    status.set('已选定窗口：' + title(grant.target))
                except Exception as error:
                    status.set(str(error))
            if sys.platform == 'win32':
                shortcut = 'Ctrl+Alt+F8'
                import windows_editor as native
                keys = native.Hotkeys(select, grant.stop)
                pick = lambda: native.editor_for(native.gui.GetForegroundWindow())
                title = lambda target: target[-1]
                edit = native.edit_document
                pump = native.gui.PumpWaitingMessages
            elif sys.platform.startswith('linux'):
                shortcut = 'Ctrl+Alt+8'
                from linux_editor import LinuxEditor
                keys = LinuxEditor(select, grant.stop)
                pick, edit, pump = keys.select, keys.call, keys.pump
                title = lambda target: target[0][-1]
            else:
                raise ValueError('Desktop adapter unavailable')
            stack.callback(keys.close)

        def enqueue(name, args):
            grant.check()
            future = Future()
            try:
                requests.put_nowait((future, name, args))
            except Full:
                raise ValueError('Panel busy')
            try:
                return future.result(timeout=6)
            except TimeoutError:
                future.cancel()
                raise ValueError('Panel timed out; check the document before retrying')

        available = [n for n in TOOLS if (options.page if n.startswith('page_') else options.desktop)]
        server, endpoint = listener(available, enqueue)
        Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.server_close)
        stack.callback(server.shutdown)
        stack.callback(grant.stop)
        tk.Label(root, text=f'授权时间 {options.minutes} 分钟。关闭面板或点击停止可撤销。').pack()
        if options.page:
            tk.Label(root, text='本地页面：' + options.page).pack()
        if options.desktop:
            tk.Label(root, text=f'切到文本编辑器后按 {shortcut} 选定窗口。Ctrl+Alt+Esc 停止。').pack()
        tk.Label(root, textvariable=status).pack()
        if getattr(options, 'managed', False):
            if sys.stdout.isatty() or sys.stdin.isatty():
                raise ValueError('Workbench pipe required')
            sys.stdout.buffer.write((json.dumps(endpoint) + '\n').encode('ascii'))
            sys.stdout.buffer.flush()
            def supervise():
                os.read(sys.stdin.fileno(), 1)  # explicit revocation or parent EOF
                grant.stop()
            Thread(target=supervise, daemon=True).start()
        tk.Button(root, text='立即停止', command=grant.stop).pack()
        root.protocol('WM_DELETE_WINDOW', grant.stop)

        def tick():
            if options.desktop:
                pump()
            try:
                grant.check()
            except ValueError:
                root.quit()
                return
            try:
                future, name, args = requests.get_nowait()
            except Empty:
                pass
            else:
                if future.set_running_or_notify_cancel():
                    try:
                        if name.startswith('desktop_'):
                            if grant.target is None:
                                raise ValueError(f'Select a document with {shortcut}')
                            result = {'type': 'text', 'text': edit(grant.target, args.get('text'))}
                        else:
                            result = page.call(name, args)
                        grant.check()
                        future.set_result(result)
                    except Exception as error:
                        future.set_exception(error)
            root.after(25, tick)
        root.after(0, tick)
        root.mainloop()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--page', metavar='HTML')
    group.add_argument('--pick', action='store_true')
    parser.add_argument('--managed', action='store_true', help=argparse.SUPPRESS)
    group.add_argument('--desktop', action='store_true')
    parser.add_argument('--minutes', type=int, choices=range(1, 11), default=5)
    parser.add_argument('--chromium', help='Path to a local Chromium headless shell')
    run(parser.parse_args())
