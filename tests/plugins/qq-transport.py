import imaplib
import os
import runpy
import smtplib
import ssl
import sys


def offline(event, args):
    if event.startswith('socket.'):
        raise AssertionError(event)


class Session:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def login(self, user, token):
        assert (user, token) == ('sender@example.invalid', 'fixture-only')
        self.logged_in = True


class Imap(Session):
    def __init__(self, host, port, ssl_context, timeout):
        assert (host, port) == ('imap.qq.com', 993)
        assert ssl_context.check_hostname and ssl_context.verify_mode == ssl.CERT_REQUIRED

    def select(self, mailbox, readonly):
        assert self.logged_in and mailbox == 'INBOX' and readonly is True
        self.selected = True
        return 'OK', []

    def uid(self, *args):
        assert self.selected and args == ('search', None, 'ALL')
        if os.environ.get('FAIL'):
            return 'NO', []
        return 'OK', [b'1 2 3 4 5 6 7 8 9 10 11 12']


class Smtp(Session):
    def __init__(self, host, port, context, timeout):
        assert (host, port) == ('smtp.qq.com', 465)
        assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED

    def send_message(self, message):
        assert self.logged_in and message['From'] == 'sender@example.invalid'
        assert message['To'] == 'receiver@example.invalid' and message['Subject'] == '进度 42'
        assert message.get_content_type() == 'text/plain'
        assert message.get_content() == '第一行\nsecond line\n'
        if os.environ.get('FAIL'):
            raise smtplib.SMTPResponseException(550, b'fixture-only')
        return {}


sys.addaudithook(offline)
imaplib.IMAP4_SSL = Imap
smtplib.SMTP_SSL = Smtp
runpy.run_path(sys.argv[1], run_name='__main__')