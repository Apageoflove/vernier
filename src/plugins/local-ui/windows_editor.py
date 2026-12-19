"""Windows foreground selection. Only a system Notepad plain-text edit is eligible."""
import ctypes
from ctypes import wintypes as W
import os
from pathlib import Path
import psutil
import win32con as C
import win32gui as gui
import win32process


def editor_for(hwnd):
    if not hwnd or gui.GetClassName(hwnd) != 'Notepad' or not gui.IsWindowEnabled(hwnd):
        raise ValueError('Select a Notepad document window')
    pid = win32process.GetWindowThreadProcessId(hwnd)[1]
    process = psutil.Process(pid)
    exe = Path(process.exe()).resolve()
    system = Path(os.environ['SystemRoot']).resolve()
    store = Path(os.environ['ProgramFiles']).resolve() / 'WindowsApps'
    system_editor = exe in (system / 'notepad.exe', system / 'System32/notepad.exe')
    store_editor = (exe.name.lower() == 'notepad.exe' and exe.is_relative_to(store) and
                    exe.relative_to(store).parts[0].lower().startswith('microsoft.windowsnotepad_') and
                    exe.relative_to(store).parts[0].lower().endswith('__8wekyb3d8bbwe'))
    if not (system_editor or store_editor):
        raise ValueError('Unsupported editor')
    edits = []
    def inspect(child, _):
        if (gui.GetClassName(child).lower() in ('edit', 'richeditd2dpt', 'richedit50w') and
            gui.IsWindowVisible(child) and gui.IsWindowEnabled(child) and
            win32process.GetWindowThreadProcessId(child)[1] == pid):
            style = gui.GetWindowLong(child, C.GWL_STYLE)
            if style & C.ES_MULTILINE and not style & (C.ES_PASSWORD | C.ES_READONLY):
                edits.append(child)
        return True
    gui.EnumChildWindows(hwnd, inspect, None)
    if len(edits) != 1:
        raise ValueError('Select a single editable document')
    return (hwnd, edits[0], pid, process.create_time(), gui.GetWindowText(hwnd))


send = ctypes.windll.user32.SendMessageTimeoutW
send.argtypes = [W.HWND, W.UINT, W.WPARAM, ctypes.c_void_p, W.UINT, W.UINT, ctypes.POINTER(ctypes.c_size_t)]
send.restype = W.LPARAM


def edit_document(target, text=None):
    hwnd, edit, *_ = target
    if gui.GetForegroundWindow() != hwnd or editor_for(hwnd) != target:
        raise ValueError('Selected document changed or lost focus')
    result = ctypes.c_size_t()
    if text is None:
        buffer = ctypes.create_unicode_buffer(4097)
        message, size = C.WM_GETTEXT, len(buffer)
    else:
        buffer = ctypes.create_unicode_buffer(text)
        message, size = C.EM_REPLACESEL, 1
    if not send(edit, message, size, buffer, C.SMTO_ABORTIFHUNG, 250, ctypes.byref(result)):
        raise ValueError('Selected document did not respond')
    return buffer.value if text is None else 'OK'


class Hotkeys:
    def __init__(self, select, stop):
        self.ids = []
        cls = gui.WNDCLASS()
        cls.lpszClassName = 'HarnessLocalUiKeys' + str(os.getpid())
        def handler(hwnd, msg, wparam, lparam):
            if msg == C.WM_HOTKEY:
                (stop if wparam == 1 else select)()
                return 0
            return gui.DefWindowProc(hwnd, msg, wparam, lparam)
        cls.lpfnWndProc = handler
        self.atom = gui.RegisterClass(cls)
        self.window = gui.CreateWindow(self.atom, '', 0, 0, 0, 0, 0, C.HWND_MESSAGE, 0, 0, None)
        try:
            for number, key in ((1, C.VK_ESCAPE), (2, C.VK_F8)):
                gui.RegisterHotKey(self.window, number, C.MOD_CONTROL | C.MOD_ALT | 0x4000, key)
                self.ids.append(number)
        except Exception:
            self.close()
            raise

    def close(self):
        for number in self.ids:
            gui.UnregisterHotKey(self.window, number)
        gui.DestroyWindow(self.window)
        gui.UnregisterClass(self.atom, 0)
