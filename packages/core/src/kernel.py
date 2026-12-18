"""Persistent Python kernel process for forge_code, driven by one JSON message per line."""

import ast
import base64
import ctypes
import io
import json
import linecache
import os
import platform
import pydoc
import re
import signal
import subprocess
import sys
import threading
import traceback
import types

STATE = {'running': False, 'sending': False, 'pending': False, 'stopped': False}
SEND_LOCK = threading.Lock()
CALL_LOCK = threading.Lock()
_CALL_SEQ = 0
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
            try:
                _execute_source(source, cell_number)
            finally:
                with CALL_LOCK:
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


IMAGE_CONTENT_TYPES = ('image/png', 'image/jpeg', 'image/webp', 'image/gif')


class Image:
    """An image returned by a tool or created in code."""

    def __init__(self, content_type, data, name='image', meta=None):
        self.content_type = content_type
        self.data = bytes(data)
        self.name = name
        self.meta = {} if meta is None else dict(meta)
        self.shown = False

    def __repr__(self):
        state = 'shown' if self.shown else 'not shown'
        return f'Image({self.content_type}, {len(self.data)} bytes, {state})'


def _is_image_object(value):
    return (
        isinstance(value, dict)
        and value.get('type') == 'image'
        and isinstance(value.get('content_type'), str)
        and isinstance(value.get('data'), str)
    )


def _images_from_value(value, prefix, path=''):
    if isinstance(value, dict):
        if _is_image_object(value):
            name = f'{prefix} {path}' if prefix and path else (path or prefix)
            meta = {}
            for key, item in value.items():
                if key in ('type', 'content_type', 'data'):
                    continue
                child = f'{path}.{key}' if path else key
                meta[key] = _images_from_value(item, prefix, child)
            data = base64.b64decode(value['data'])
            return Image(value['content_type'], data, name=name, meta=meta)
        result = {}
        for key, item in value.items():
            child = f'{path}.{key}' if path else key
            result[key] = _images_from_value(item, prefix, child)
        return result
    if isinstance(value, list):
        return [
            _images_from_value(item, prefix, f'{path}[{index}]')
            for index, item in enumerate(value)
        ]
    if isinstance(value, tuple):
        return tuple(
            _images_from_value(item, prefix, f'{path}[{index}]')
            for index, item in enumerate(value)
        )
    return value


def _image_content_type(data):
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if data.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if data.startswith(b'GIF87a') or data.startswith(b'GIF89a'):
        return 'image/gif'
    if len(data) >= 12 and data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        return 'image/webp'
    raise ValueError('not a PNG, JPEG, WebP or GIF image')


def _send_image(image, caption=None):
    if image.content_type not in IMAGE_CONTENT_TYPES:
        raise ValueError(f'unsupported image content type: {image.content_type}')
    _send({
        'op': 'image',
        'name': caption if caption is not None else image.name,
        'content_type': image.content_type,
        'data': base64.b64encode(image.data).decode('ascii'),
    })
    image.shown = True


def _show_images(value, caption=None):
    if isinstance(value, Image):
        _send_image(value, caption)
        _show_images(value.meta, caption)
        return
    if isinstance(value, dict):
        for item in value.values():
            _show_images(item, caption)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _show_images(item, caption)


def _show_bytes(data, name, caption):
    content_type = _image_content_type(data)
    _send_image(Image(content_type, data, name=name), caption)


def _float_to_uint8(array, numpy):
    finite = numpy.isfinite(array)
    pixel_values = numpy.zeros(array.shape, dtype=numpy.float64)
    finite_values = array[finite]
    if finite_values.size > 0:
        low = finite_values.min()
        high = finite_values.max()
        if low >= 0 and high <= 1:
            scaled = finite_values * 255.0
        elif high == low:
            scaled = numpy.zeros(finite_values.shape, dtype=numpy.float64)
        else:
            scaled = (finite_values - low) * (255.0 / (high - low))
        pixel_values[finite] = scaled
    pixel_values = numpy.clip(numpy.rint(pixel_values), 0, 255)
    return pixel_values.astype(numpy.uint8)


def show(x, caption=None):
    """Hand over an image or every image in a value to the model."""
    if isinstance(x, Image):
        _show_images(x, caption)
        return
    if isinstance(x, (dict, list, tuple)):
        _show_images(x, caption)
        return
    if isinstance(x, (str, os.PathLike)):
        path = os.fsdecode(os.fspath(x))
        with open(path, 'rb') as file:
            data = file.read()
        _show_bytes(data, os.path.basename(path), caption)
        return
    if isinstance(x, (bytes, bytearray, memoryview)):
        _show_bytes(bytes(x), 'image', caption)
        return
    if callable(getattr(x, 'savefig', None)):
        buffer = io.BytesIO()
        x.savefig(buffer, format='png')
        _show_bytes(buffer.getvalue(), 'image', caption)
        return
    if callable(getattr(x, 'save', None)) and hasattr(x, 'size'):
        buffer = io.BytesIO()
        x.save(buffer, format='PNG')
        _show_bytes(buffer.getvalue(), 'image', caption)
        return
    if hasattr(x, '__array_interface__'):
        try:
            import numpy
            from PIL import Image as PILImage
        except ImportError:
            raise TypeError('show() needs numpy and Pillow to encode an array: install numpy pillow')
        array = numpy.asarray(x)
        if array.dtype.kind == 'b':
            array = numpy.where(array, 255, 0).astype(numpy.uint8)
        elif array.dtype.kind == 'f':
            array = _float_to_uint8(array, numpy)
        picture = PILImage.fromarray(array)
        buffer = io.BytesIO()
        picture.save(buffer, format='PNG')
        _show_bytes(buffer.getvalue(), 'image', caption)
        return
    raise TypeError('show() takes an Image, a tool result, an image file, image bytes, an array, a PIL image or a matplotlib figure')


class ToolError(Exception):
    """A tool call that failed or was refused."""

    def __init__(self, message='', code=None, retryable=False, details=None, skill=None, tool=None, invocation_id=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details
        self.skill = skill
        self.tool = tool
        self.invocation_id = invocation_id

    def __str__(self):
        if self.code:
            text = f'{self.code}: {self.message}'
        else:
            text = self.message
        if self.retryable:
            text += ' [retryable]'
        if self.skill and self.tool:
            text += f' ({self.skill} {self.tool})'
        return text


class OutcomeUnknown(ToolError):
    """A tool call whose outcome could not be confirmed."""

    def __init__(self, message='', code=None, retryable=False, details=None, skill=None, tool=None, invocation_id=None):
        super().__init__(message, code=code, retryable=False, details=details, skill=skill, tool=tool, invocation_id=invocation_id)


class ToolStopped(ToolError):
    """A tool call that stopped before it finished: stopped by the skill or the Gateway, or cancelled."""


def _error_from_reply(error):
    kind = error.get('kind')
    skill = error.get('skill')
    tool = error.get('tool')
    details = error.get('details')
    if details is not None:
        prefix = f'{skill} {tool}' if skill and tool else ''
        details = _images_from_value(details, prefix, 'error')
    kwargs = {
        'message': error.get('message') or '',
        'code': error.get('code'),
        'retryable': bool(error.get('retryable', False)),
        'details': details,
        'skill': skill,
        'tool': tool,
        'invocation_id': error.get('invocationId'),
    }
    if kind == 'unknown':
        return OutcomeUnknown(**kwargs)
    if kind == 'stopped':
        return ToolStopped(**kwargs)
    return ToolError(**kwargs)


def _rpc(method, params):
    global _CALL_SEQ
    if not STATE['running']:
        raise RuntimeError('tools can only be called while code is running')
    with CALL_LOCK:
        if not STATE['running']:
            raise RuntimeError('tools can only be called while code is running')
        _CALL_SEQ += 1
        call_id = _CALL_SEQ
        message = {'op': 'call', 'id': call_id, 'method': method, 'params': params}
        if STATE['stopped']:
            message['after_stop'] = True
        _send(message)
        while True:
            line = RX.readline()
            if not line:
                raise RuntimeError('the host closed the connection')
            try:
                reply = json.loads(line)
            except Exception:
                continue
            if isinstance(reply, dict) and reply.get('op') == 'reply' and reply.get('id') == call_id:
                break
        if reply.get('ok'):
            value = reply.get('value')
            if method == 'tool':
                value = _images_from_value(value, f'{params.get("skill", "")} {params.get("tool", "")}')
            return value
        error = reply.get('error')
        if not isinstance(error, dict):
            error = {'message': 'the tool request failed'}
        if error.get('kind') == 'interrupted':
            STATE['stopped'] = True
            if threading.current_thread() is not threading.main_thread():
                signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)
            raise KeyboardInterrupt
        raise _error_from_reply(error)


def _encode_value(value):
    if isinstance(value, Image):
        encoded = {
            'type': 'image',
            'content_type': value.content_type,
            'data': base64.b64encode(value.data).decode('ascii'),
        }
        for key, item in value.meta.items():
            encoded[key] = _encode_value(item)
        return encoded
    if isinstance(value, dict):
        return {key: _encode_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_encode_value(item) for item in value]
    tolist = getattr(value, 'tolist', None)
    if callable(tolist):
        return _encode_value(tolist())
    json.dumps(value, allow_nan=False)
    return value


_TYPE_NAMES = {
    'string': 'str',
    'number': 'float',
    'integer': 'int',
    'boolean': 'bool',
    'object': 'dict',
}


def _ref_name(ref):
    for prefix in ('#/$defs/', '#/definitions/'):
        if ref.startswith(prefix):
            return ref[len(prefix):]
    return None


def _type_name(name, schema, root, refs):
    if name == 'array':
        items = schema.get('items')
        if isinstance(items, dict):
            element = _type_text(items, root, refs)
            if element != 'any':
                return f'list[{element}]'
        return 'list'
    return _TYPE_NAMES.get(name, 'any')


def _type_text(schema, root, refs=()):
    if not isinstance(schema, dict):
        return 'any'
    ref = schema.get('$ref')
    if isinstance(ref, str):
        name = _ref_name(ref)
        if name is None:
            return 'any'
        if ref.startswith('#/$defs/'):
            definitions = root.get('$defs')
        else:
            definitions = root.get('definitions')
        target = definitions.get(name) if isinstance(definitions, dict) else None
        if isinstance(target, dict) and name not in refs:
            return _type_text(target, root, refs + (name,))
        return name
    enum = schema.get('enum')
    if isinstance(enum, list):
        return '|'.join(repr(value) for value in enum)
    for key in ('anyOf', 'oneOf'):
        options = schema.get(key)
        if isinstance(options, list):
            parts = []
            for option in options:
                if isinstance(option, dict) and option.get('type') == 'null':
                    continue
                parts.append(_type_text(option, root, refs))
            return '|'.join(parts) if parts else 'any'
    schema_type = schema.get('type')
    if isinstance(schema_type, list):
        parts = [_type_name(item, schema, root, refs) for item in schema_type if item != 'null']
        return '|'.join(parts) if parts else 'any'
    if isinstance(schema_type, str):
        return _type_name(schema_type, schema, root, refs)
    return 'any'


def _tool_parameters(spec):
    schema = spec.get('input_schema')
    if not isinstance(schema, dict):
        return None
    properties = schema.get('properties')
    if not isinstance(properties, dict):
        return None
    required = schema.get('required')
    required_names = set(required) if isinstance(required, list) else set()
    names = [name for name in properties if name in required_names]
    names.extend(name for name in properties if name not in required_names)
    return schema, properties, required_names, names


def _signature(spec):
    tool_id = spec.get('tool_id', '')
    parameters = _tool_parameters(spec)
    if parameters is None:
        return f'{tool_id}(...)'
    schema, properties, required_names, names = parameters
    parts = []
    for name in names:
        prop = properties.get(name)
        if not isinstance(prop, dict):
            prop = {}
        type_text = _type_text(prop, schema)
        if name in required_names:
            parts.append(f'{name}: {type_text}')
        elif 'default' in prop:
            parts.append(f'{name}: {type_text} = {repr(prop["default"])}')
        else:
            parts.append(f'{name}?: {type_text}')
    return f"{tool_id}({', '.join(parts)})"


def _first_sentence(description):
    if not isinstance(description, str) or not description:
        return ''
    cut = len(description)
    dot = description.find('. ')
    if dot != -1:
        cut = min(cut, dot + 1)
    newline = description.find('\n')
    if newline != -1:
        cut = min(cut, newline)
    return description[:cut]


def _tool_line(spec):
    line = f"  {_signature(spec)}  {spec.get('semantics', '')}"
    sentence = _first_sentence(spec.get('description'))
    if sentence:
        line += f'  {sentence}'
    return line


def _tool_listing(label, specs):
    ordered = sorted(specs, key=lambda spec: spec.get('tool_id', ''))
    noun = 'tool' if len(ordered) == 1 else 'tools'
    lines = [f'{label} ({len(ordered)} {noun})']
    lines.extend(_tool_line(spec) for spec in ordered)
    return '\n'.join(lines)


def _tool_head(spec):
    return f"{_signature(spec)}  {spec.get('semantics', '')}"


def _merge_arguments(name, args, kwargs):
    if len(args) > 1:
        raise TypeError(f'{name}() takes at most one positional argument besides the tool id')
    if args and not isinstance(args[0], dict):
        raise TypeError(f'the positional argument of {name}() must be a dict')
    arguments = {}
    if args:
        arguments.update(args[0])
    arguments.update(kwargs)
    return arguments


class Call:
    """A tool call started with a handle's start()."""

    def __init__(self, skill, tool, call, invocation_id=None):
        self.skill = skill
        self.tool = tool
        self.invocation_id = invocation_id
        self._call = call
        self._has_result = False
        self._result = None
        self._error = None

    def wait(self, timeout=None):
        if self._has_result:
            if self._error is not None:
                raise self._error
            return self._result
        params = {'call': self._call}
        if timeout is not None:
            params['timeout_ms'] = int(timeout * 1000)
        try:
            reply = _rpc('wait', params)
        except ToolError as error:
            self._error = error
            self._has_result = True
            _rpc('release', {'call': self._call})
            raise
        if not reply.get('finished'):
            raise TimeoutError(f'{self.skill} {self.tool} has not finished after {timeout} s')
        self._result = _images_from_value(reply.get('outputs'), f'{self.skill} {self.tool}')
        self._has_result = True
        _rpc('release', {'call': self._call})
        return self._result

    def cancel(self):
        return _rpc('cancel', {'call': self._call})['status']

    def done(self):
        if self._has_result:
            return True
        return bool(_rpc('poll', {'call': self._call})['done'])

    def __repr__(self):
        state = 'running'
        if self._has_result:
            state = 'failed' if self._error is not None else 'succeeded'
        invocation = f', invocation {self.invocation_id}' if self.invocation_id is not None else ''
        return f'Call({self.skill} {self.tool}{invocation}, {state})'


class _Skill:
    def __init__(self, skill, specs, started_at):
        self._skill = skill
        self._specs = specs
        self._started_at = started_at
        self._by_id = {spec.get('tool_id'): spec for spec in specs}

    def __repr__(self):
        return _tool_listing(self._skill, self._specs)

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return _ToolPath(self, name)

    def call(self, tool_id, *args, **kwargs):
        arguments = _merge_arguments('call', args, kwargs)
        spec = self._by_id.get(tool_id)
        if spec is None:
            raise ToolError(code='FORGE_CODE_UNKNOWN_TOOL', message=f"{self._skill} has no tool '{tool_id}'")
        return _rpc('tool', {
            'skill': self._skill,
            'tool': tool_id,
            'arguments': _encode_value(arguments),
            'semantics': spec.get('semantics'),
            'started_at': self._started_at,
        })

    def start(self, tool_id, *args, **kwargs):
        arguments = _merge_arguments('start', args, kwargs)
        spec = self._by_id.get(tool_id)
        if spec is None:
            raise ToolError(code='FORGE_CODE_UNKNOWN_TOOL', message=f"{self._skill} has no tool '{tool_id}'")
        reply = _rpc('start', {
            'skill': self._skill,
            'tool': tool_id,
            'arguments': _encode_value(arguments),
            'semantics': spec.get('semantics'),
            'started_at': self._started_at,
        })
        return Call(self._skill, tool_id, reply['call'], reply.get('invocation_id'))


class _ToolPath:
    def __init__(self, handle, path):
        self._handle = handle
        self._path = path

    def __repr__(self):
        spec = self._spec()
        if spec is not None:
            return _tool_head(spec)
        prefix = self._path + '.'
        specs = [item for item in self._handle._specs if item.get('tool_id', '').startswith(prefix)]
        return _tool_listing(f'{self._handle._skill} {self._path}', specs)

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        return _ToolPath(self._handle, f'{self._path}.{name}')

    def __call__(self, *args, **kwargs):
        return self._handle.call(self._path, *args, **kwargs)

    def _spec(self):
        return self._handle._by_id.get(self._path)


class _Forge:
    def skills(self):
        return _rpc('skills', {})

    def skill(self, name):
        listing = _rpc('tools', {'skill': name})
        if not isinstance(listing, dict):
            listing = {}
        specs = listing.get('tools')
        if not isinstance(specs, list):
            specs = []
        return _Skill(name, [spec for spec in specs if isinstance(spec, dict)], listing.get('started_at'))


_FORGE = _Forge()


def _print_tool_help(spec):
    print(_tool_head(spec))
    description = spec.get('description')
    if isinstance(description, str) and description:
        print(description)
    parameters = _tool_parameters(spec)
    if parameters is None:
        return
    schema, properties, required_names, names = parameters
    for name in names:
        prop = properties.get(name)
        if not isinstance(prop, dict):
            prop = {}
        type_text = _type_text(prop, schema)
        if name in required_names:
            line = f'  {name} (required): {type_text}'
        else:
            line = f'  {name}: {type_text}'
            if 'default' in prop:
                line += f' = {repr(prop["default"])}'
        description = prop.get('description')
        if isinstance(description, str) and description:
            line += f'  {description}'
        print(line)


def help(x):
    """Print the tools of a handle or group, a tool's documentation, or an object's documentation."""
    if isinstance(x, _ToolPath):
        spec = x._spec()
        if spec is not None:
            _print_tool_help(spec)
            return
        print(repr(x))
        return
    if isinstance(x, _Skill):
        print(repr(x))
        return
    print(pydoc.render_doc(x, renderer=pydoc.plaintext))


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
NAMESPACE.update({
    'forge': _FORGE,
    'Image': Image,
    'show': show,
    'ToolError': ToolError,
    'OutcomeUnknown': OutcomeUnknown,
    'ToolStopped': ToolStopped,
    'help': help,
})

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
