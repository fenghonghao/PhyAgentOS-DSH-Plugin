"""Persistent Python kernel process for forge_code, driven by one JSON message per line."""

import ast
import ctypes
import json
import linecache
import os
import platform
import re
import signal
import subprocess
import sys
import threading
import traceback
import types

STATE = {'running': False, 'sending': False, 'pending': False, 'stopped': False}
SEND_LOCK = threading.Lock()
NAMESPACE = {}
_STDOUT = None
_STDERR = None
_CELL = 0
_CELL_FILE = re.compile(r'^<cell (\d+)>$')


def _on_sigint(signum, frame):
    STATE['stopped'] = True
    if not STATE['running']:
        return
    if STATE['sending']:
        STATE['pending'] = True
        return
    raise KeyboardInterrupt


def _send(message):
    line = json.dumps(message, allow_nan=False) + '\n'
    main = threading.current_thread() is threading.main_thread()
    with SEND_LOCK:
        if main:
            STATE['sending'] = True
        try:
            TX.write(line)
            TX.flush()
        finally:
            if main:
                STATE['sending'] = False
    if main and STATE['pending']:
        STATE['pending'] = False
        raise KeyboardInterrupt


def _flush_streams():
    for stream in (sys.stdout, sys.stderr, _STDOUT, _STDERR):
        if stream is None:
            continue
        flush = getattr(stream, 'flush', None)
        if flush is not None:
            flush()


def _flush_c():
    try:
        ctypes.CDLL(None).fflush(None)
    except Exception:
        pass


def _write_marker(marker, kind, cell_id):
    os.write(1, b'\x1e' + marker.encode('utf-8') + b' ' + kind + b' ' + str(cell_id).encode('utf-8') + b'\n')


def _format_error(exc, cell_number):
    if isinstance(exc, SyntaxError):
        return ''.join(traceback.format_exception_only(type(exc), exc)).rstrip('\n')
    lines = [f'Traceback (cell {cell_number}):']
    frames = []
    tb = exc.__traceback__
    extracted = traceback.extract_tb(tb) if tb is not None else []
    for frame in extracted:
        match = _CELL_FILE.match(frame.filename)
        if match is not None:
            frames.append((int(match.group(1)), frame.lineno))
    for number, lineno in frames[-6:]:
        source = linecache.getline(f'<cell {number}>', lineno).strip()
        if number == cell_number:
            lines.append(f'  line {lineno}: {source}')
        else:
            lines.append(f'  cell {number} line {lineno}: {source}')
    name = type(exc).__name__
    message = str(exc)
    lines.append(f'{name}: {message}' if message else name)
    return '\n'.join(lines)


def _execute_source(source, cell_number):
    filename = f'<cell {cell_number}>'
    linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
    tree = ast.parse(source, filename, 'exec')
    body = tree.body
    last = None
    if body and isinstance(body[-1], ast.Expr):
        last = body[-1]
        body = body[:-1]
    if body:
        exec(compile(ast.Module(body=body, type_ignores=[]), filename, 'exec'), NAMESPACE)
    if last is not None:
        value = eval(compile(ast.Expression(last.value), filename, 'eval'), NAMESPACE)
        if value is not None:
            print(repr(value))


def _run_cell(message):
    global _CELL
    cell_id = message.get('id')
    source = message.get('code', '')
    marker = message.get('marker', '')
    _CELL += 1
    cell_number = _CELL
    STATE['stopped'] = False
    signal.signal(signal.SIGINT, _on_sigint)
    sys.stdout = _STDOUT
    sys.stderr = _STDERR
    error = None
    try:
        try:
            STATE['running'] = True
            _send({'op': 'started', 'id': cell_id})
            _flush_streams()
            _write_marker(marker, b'begin', cell_id)
            _execute_source(source, cell_number)
            STATE['running'] = False
        except BaseException as exc:
            STATE['running'] = False
            if error is None:
                error = _format_error(exc, cell_number)
        try:
            _flush_streams()
            _flush_c()
        except BaseException as exc:
            if error is None:
                error = _format_error(exc, cell_number)
        try:
            _write_marker(marker, b'end', cell_id)
        except BaseException as exc:
            if error is None:
                error = _format_error(exc, cell_number)
    except BaseException as exc:
        STATE['running'] = False
        if error is None:
            try:
                error = _format_error(exc, cell_number)
            except BaseException:
                pass
    finally:
        try:
            _send({'op': 'done', 'id': cell_id, 'error': error})
        except BaseException:
            pass


def _main():
    for line in RX:
        try:
            message = json.loads(line)
        except Exception:
            continue
        if isinstance(message, dict) and message.get('op') == 'exec':
            _run_cell(message)


RX = os.fdopen(3, 'r', encoding='utf-8', newline='\n')
TX = os.fdopen(4, 'w', encoding='utf-8', newline='\n')
os.set_inheritable(3, False)
os.set_inheritable(4, False)

if sys.path:
    sys.path[0] = ''

MODULE = types.ModuleType('__main__')
sys.modules['__main__'] = MODULE
NAMESPACE = MODULE.__dict__

signal.signal(signal.SIGINT, _on_sigint)

r, w = os.pipe()
subprocess.Popen(['cat'], stdin=r, stdout=1, close_fds=True)
os.dup2(w, 1)
os.dup2(w, 2)
os.close(r)
os.close(w)
sys.stdout.reconfigure(encoding='utf-8', errors='backslashreplace')
sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
_STDOUT = sys.stdout
_STDERR = sys.stderr

_send({'op': 'ready', 'pid': os.getpid(), 'python': platform.python_version()})

_main()
