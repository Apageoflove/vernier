"""Exercise real Win32 messages only against this process's disposable windows."""
from contextlib import ExitStack
import os
from pathlib import Path
from unittest.mock import patch
import windows_editor as w
from panel import Grant

C, gui = w.C, w.gui

def denied(fn):
    try:
        fn()
    except ValueError:
        return
    raise AssertionError('Expected rejection')

with ExitStack() as stack:
    def window(cls, title):
        kind = gui.WNDCLASS()
        kind.lpszClassName = cls
        kind.lpfnWndProc = gui.DefWindowProc
        atom = gui.RegisterClass(kind)
        stack.callback(gui.UnregisterClass, atom, 0)
        hwnd = gui.CreateWindow(atom, title, C.WS_OVERLAPPEDWINDOW, 0, 0, 320, 150, 0, 0, 0, None)
        stack.callback(gui.DestroyWindow, hwnd)
        gui.ShowWindow(hwnd, C.SW_SHOW)
        return hwnd

    doc = window('Notepad', 'Harness disposable document')
    field = gui.CreateWindow('EDIT', '', C.WS_CHILD | C.WS_VISIBLE | C.ES_MULTILINE, 4, 4, 200, 80, doc, 1, 0, None)
    other = window('HarnessConsentFixture', 'Approval')
    denied(lambda: w.editor_for(other))
    denied(lambda: w.editor_for(doc))  # Python cannot claim the Notepad class alone.
    with patch.object(gui, 'GetForegroundWindow', return_value=doc) as foreground, patch.object(w.psutil.Process, 'exe', return_value=str(Path(os.environ['SystemRoot'], 'System32/notepad.exe'))):
        target = w.editor_for(doc)
        w.edit_document(target, 'Disposable text')
        assert w.edit_document(target) == 'Disposable text'
        foreground.return_value = other
        denied(lambda: w.edit_document(target, 'Wrong window'))
    grant = Grant(60)
    grant.target = target
    keys = w.Hotkeys(lambda: None, grant.stop)
    stack.callback(keys.close)
    gui.PostMessage(keys.window, C.WM_HOTKEY, 1, 0)
    gui.PumpWaitingMessages()
    denied(grant.check)
    assert grant.target is None
    denied(Grant(0).check)
print('Disposable native editor, identity/focus guards, stop message and expiry passed')
