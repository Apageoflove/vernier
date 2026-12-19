"""X11/AT-SPI adapter for distro-installed Mousepad and gedit."""
import os
from pathlib import Path
import pyatspi as ax
from Xlib import X, XK, display


class LinuxEditor:
    def __init__(self, select, stop):
        if os.environ.get('XDG_SESSION_TYPE') != 'x11':
            raise RuntimeError('Desktop selection requires an X11 session')
        self.display = display.Display()
        self.root = self.display.screen().root
        self.keys = {}
        errors = []
        try:
            for key, callback in [('Escape', stop), ('8', select)]:
                code = self.display.keysym_to_keycode(XK.string_to_keysym(key))
                self.keys[code] = callback
                for locks in (0, X.LockMask, X.Mod2Mask, X.LockMask | X.Mod2Mask):
                    self.root.grab_key(code, X.ControlMask | X.Mod1Mask | locks, False,
                        X.GrabModeAsync, X.GrabModeAsync, onerror=lambda *args: errors.append(True))
            self.display.sync()
            if errors:
                raise RuntimeError('Emergency or selection key unavailable')
        except Exception:
            self.close()
            raise

    def pump(self):
        while self.display.pending_events():
            event = self.display.next_event()
            if event.type == X.KeyPress and event.detail in self.keys:
                self.keys[event.detail]()

    def foreground(self):
        atom = self.display.intern_atom
        prop = self.root.get_full_property(atom('_NET_ACTIVE_WINDOW'), X.AnyPropertyType)
        win = self.display.create_resource_object('window', int(prop.value[0]))
        pid = int(win.get_full_property(atom('_NET_WM_PID'), X.AnyPropertyType).value[0])
        title = bytes(win.get_full_property(atom('_NET_WM_NAME'), X.AnyPropertyType).value).decode('utf8')
        if Path('/proc', str(pid), 'exe').resolve() not in (Path('/usr/bin/mousepad'), Path('/usr/bin/gedit')):
            raise ValueError('Select a Mousepad or gedit document')
        return win.id, pid, title

    def select(self):
        identity = self.foreground()
        _, pid, title = identity
        matches = []
        for app in ax.Registry.getDesktop(0):
            if app.get_process_id() != pid:
                continue
            for window in app:
                if window.name != title or not window.getState().contains(ax.STATE_ACTIVE):
                    continue
                def editor(node):
                    state = node.getState()
                    return (node.getRole() == ax.ROLE_TEXT and state.contains(ax.STATE_MULTI_LINE) and
                            state.contains(ax.STATE_FOCUSED) and state.contains(ax.STATE_EDITABLE))
                matches.extend(ax.findAllDescendants(window, editor))
        if len(matches) != 1:
            raise ValueError('Focus the document text first')
        return identity, matches[0]

    def call(self, target, text):
        identity, node = target
        current, focused = self.select()
        if current != identity or node != focused:
            raise ValueError('Selected document changed or lost focus')
        content = node.queryText()
        if text is None:
            return content.getText(0, min(4096, content.characterCount))
        if not node.queryEditableText().insertText(content.caretOffset, text, len(text)):
            raise ValueError('Editor rejected insertion')
        return 'OK'

    def close(self):
        self.display.close()
