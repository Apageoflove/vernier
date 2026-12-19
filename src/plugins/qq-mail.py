import email.message
import imaplib
import json
import os
import smtplib
import ssl
import sys

sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")
fields = {key: {"type": "string"} for key in ("to", "subject", "body")}
tools = [{"name": name, "inputSchema": {"type": "object", "properties": props, "required": list(props)}} for name, props in [("list_inbox", {}), ("send_mail", fields)]]


def invoke(name, args):
    user, token = os.environ["MAIL_ADDRESS"], os.environ["ACCOUNT_TOKEN"]
    context = ssl.create_default_context()
    if name == "list_inbox":
        with imaplib.IMAP4_SSL("imap.qq.com", 993, ssl_context=context, timeout=8) as conn:
            conn.login(user, token)
            if conn.select("INBOX", readonly=True)[0] != "OK":
                raise ValueError("select")
            status, data = conn.uid("search", None, "ALL")
            if status != "OK":
                raise ValueError("search")
            return data[0].decode("ascii").split()[-10:][::-1]
    if name != "send_mail":
        raise ValueError("unknown tool")
    mail = email.message.EmailMessage()
    mail["From"], mail["To"], mail["Subject"] = user, args["to"], args["subject"]
    mail.set_content(args["body"])
    with smtplib.SMTP_SSL("smtp.qq.com", 465, context=context, timeout=8) as conn:
        conn.login(user, token)
        conn.send_message(mail)
    return "SMTP 已接受邮件"


for line in sys.stdin:
    msg = {}
    try:
        msg = json.loads(line)
        if "id" not in msg:
            continue
        method = msg["method"]
        if method == "initialize":
            result = {"protocolVersion": msg["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "qq-mail", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": tools}
        elif method == "tools/call":
            p = msg["params"]
            result = {"content": [{"type": "text", "text": json.dumps(invoke(p["name"], p.get("arguments", {})), ensure_ascii=False)}]}
        else:
            raise ValueError("unknown method")
        response = {"result": result}
    except Exception:
        response = {"error": {"code": -32000, "message": "QQ 邮箱操作失败，请检查网络、参数、IMAP/SMTP 开关及授权码"}}
    print(json.dumps({"jsonrpc": "2.0", "id": msg.get("id"), **response}), flush=True)
