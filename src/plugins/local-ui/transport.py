"""Stateless MCP transport. The foreground control panel owns the actual grant."""
import hmac
import json
import secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class SubmissionBlocked(ValueError):
    pass


TEXT = {'type': 'string', 'maxLength': 4096}
LABEL = {'type': 'string', 'maxLength': 200}
TOOLS = {
    'page_snapshot': ('Read the selected HTML document accessibility tree', {}),
    'page_screenshot': ('Capture the selected document viewport as JPEG', {}),
    'page_fill': ('Fill a textbox by its exact accessible label', {'role': {'enum': ['textbox']}, 'label': LABEL, 'text': TEXT}),
    'page_click': ('Activate a named document control', {'role': {'enum': ['button', 'checkbox', 'radio', 'switch']}, 'label': LABEL}),
    'desktop_read': ('Read up to 4096 characters of the selected foreground document', {}),
    'desktop_insert': ('Insert plain text in the selected foreground document', {'text': TEXT}),
}


def dispatch(msg, available, invoke):
    method = msg.get('method')
    if method == 'initialize':
        supported = ('2025-11-25', '2025-06-18', '2025-03-26')
        version = msg.get('params', {}).get('protocolVersion')
        return {'protocolVersion': version if version in supported else supported[0],
                'capabilities': {'tools': {}}, 'serverInfo': {'name': 'local-ui', 'version': '1.0.0'}}
    if method == 'ping':
        return {}
    if method == 'tools/list':
        return {'tools': [{'name': n, 'description': TOOLS[n][0], 'inputSchema': {'type': 'object',
            'properties': TOOLS[n][1], 'required': list(TOOLS[n][1]), 'additionalProperties': False}} for n in available]}
    if method != 'tools/call':
        raise LookupError('Unknown MCP method')
    params = msg.get('params', {})
    name, args = params.get('name'), params.get('arguments', {})
    if name not in available or not isinstance(args, dict) or args.keys() != TOOLS[name][1].keys():
        raise ValueError('Unknown tool or invalid arguments')
    for key, rule in TOOLS[name][1].items():
        value = args[key]
        if not isinstance(value, str) or '\0' in value or len(value) > rule.get('maxLength', 4096) or ('enum' in rule and value not in rule['enum']):
            raise ValueError('Invalid tool argument')
    try:
        return {'content': [invoke(name, args)]}
    except Exception as error:
        if name in ('page_fill', 'page_click'):
            blocked = isinstance(error, SubmissionBlocked)
            receipt = {'status': 'submission_blocked' if blocked else 'action_failed',
                       'submission': 'not_started' if blocked else 'unconfirmed', 'message': str(error)[:300]}
            return {'isError': True, 'content': [{'type': 'text', 'text': json.dumps(receipt)}]}
        return {'isError': True, 'content': [{'type': 'text', 'text': str(error)[:300]}]}


def listener(available, invoke):
    token = secrets.token_urlsafe(32)
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_): pass

        def do_POST(self):
            self.connection.settimeout(4)
            if (self.path != '/mcp' or self.headers.get('Host') != '127.0.0.1:' + str(self.server.server_port)
                    or self.headers.get('Origin') is not None or not hmac.compare_digest(
                    self.headers.get('Authorization', ''), 'Bearer ' + token)):
                return self.send_error(403)
            try:
                size = int(self.headers.get('Content-Length', 0))
                if not 0 < size <= 32768 or self.headers.get_content_type() != 'application/json':
                    return self.send_error(400)
                msg = json.loads(self.rfile.read(size))
                if not isinstance(msg, dict) or msg.get('jsonrpc') != '2.0' or not isinstance(msg.get('method'), str):
                    return self.send_error(400)
                if 'id' not in msg:
                    self.send_response(202)
                    self.end_headers()
                    return
                response = {'jsonrpc': '2.0', 'id': msg['id']}
                try:
                    response['result'] = dispatch(msg, available, invoke)
                except (LookupError, ValueError, TypeError, AttributeError) as error:
                    response['error'] = {'code': -32601 if isinstance(error, LookupError) else -32602, 'message': str(error)}
                body = json.dumps(response).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(body)
            except (ValueError, OSError):
                self.close_connection = True
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    endpoint = {'url': f'http://127.0.0.1:{server.server_port}/mcp', 'headers': {'Authorization': 'Bearer ' + token}}
    return server, endpoint
