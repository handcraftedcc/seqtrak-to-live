"""Windows MIDI ports through winmm, for running outside Live."""

import ctypes
import queue
import time
from ctypes import wintypes

_winmm = ctypes.WinDLL("winmm")
_CALLBACK = ctypes.WINFUNCTYPE(
    None, ctypes.c_void_p, wintypes.UINT, ctypes.c_size_t, ctypes.c_size_t, ctypes.c_size_t
)
_CALLBACK_FUNCTION = 0x30000
_MIM_DATA, _MIM_LONGDATA = 0x3C3, 0x3C4
_BUFFER_SIZE, _BUFFER_COUNT = 4096, 32


class _Header(ctypes.Structure):
    _fields_ = [
        ("data", ctypes.c_void_p),
        ("length", wintypes.DWORD),
        ("recorded", wintypes.DWORD),
        ("user", ctypes.c_size_t),
        ("flags", wintypes.DWORD),
        ("next", ctypes.c_void_p),
        ("reserved", ctypes.c_size_t),
        ("offset", wintypes.DWORD),
        ("reserved2", ctypes.c_size_t * 8),
    ]


class _InCaps(ctypes.Structure):
    _fields_ = [
        ("mid", wintypes.WORD), ("pid", wintypes.WORD), ("version", wintypes.UINT),
        ("name", wintypes.WCHAR * 32), ("support", wintypes.DWORD),
    ]


class _OutCaps(ctypes.Structure):
    _fields_ = [
        ("mid", wintypes.WORD), ("pid", wintypes.WORD), ("version", wintypes.UINT),
        ("name", wintypes.WCHAR * 32), ("technology", wintypes.WORD), ("voices", wintypes.WORD),
        ("notes", wintypes.WORD), ("channels", wintypes.WORD), ("support", wintypes.DWORD),
    ]


_winmm.midiInGetDevCapsW.argtypes = [ctypes.c_size_t, ctypes.c_void_p, wintypes.UINT]
_winmm.midiOutGetDevCapsW.argtypes = [ctypes.c_size_t, ctypes.c_void_p, wintypes.UINT]
_winmm.midiInOpen.argtypes = [
    ctypes.c_void_p, wintypes.UINT, _CALLBACK, ctypes.c_size_t, wintypes.DWORD
]
_winmm.midiOutOpen.argtypes = [
    ctypes.c_void_p, wintypes.UINT, ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD
]
for _name in ("midiInPrepareHeader", "midiInAddBuffer", "midiInUnprepareHeader",
              "midiOutPrepareHeader", "midiOutLongMsg", "midiOutUnprepareHeader"):
    getattr(_winmm, _name).argtypes = [ctypes.c_void_p, ctypes.c_void_p, wintypes.UINT]
for _name in ("midiInStart", "midiInReset", "midiInClose", "midiOutReset", "midiOutClose"):
    getattr(_winmm, _name).argtypes = [ctypes.c_void_p]
_winmm.midiOutShortMsg.argtypes = [ctypes.c_void_p, wintypes.DWORD]


def _names(count, get_caps, caps_type):
    names = []
    for index in range(count):
        caps = caps_type()
        get_caps(index, ctypes.byref(caps), ctypes.sizeof(caps))
        names.append(caps.name)
    return names


def input_names():
    return _names(_winmm.midiInGetNumDevs(), _winmm.midiInGetDevCapsW, _InCaps)


def output_names():
    return _names(_winmm.midiOutGetNumDevs(), _winmm.midiOutGetDevCapsW, _OutCaps)


def _check(code, what):
    if code:
        raise OSError("%s failed (winmm error %d); is another program using the port?" % (what, code))


class Port:
    """The first input and output whose names contain `name`."""

    def __init__(self, name="SEQTRAK"):
        def find(names):
            for index, candidate in enumerate(names):
                if name.lower() in candidate.lower():
                    return index
            raise OSError("No MIDI port called %s. Found: %s" % (name, ", ".join(names) or "none"))

        in_index, out_index = find(input_names()), find(output_names())
        self.received = queue.Queue()  # (time, message)
        self._sysex = bytearray()
        self._closing = False
        self._in, self._out = ctypes.c_void_p(), ctypes.c_void_p()
        self._callback = _CALLBACK(self._on_message)
        _check(_winmm.midiOutOpen(ctypes.byref(self._out), out_index, None, 0, 0), "Opening MIDI out")
        code = _winmm.midiInOpen(
            ctypes.byref(self._in), in_index, self._callback, 0, _CALLBACK_FUNCTION
        )
        if code:
            _winmm.midiOutClose(self._out)
            _check(code, "Opening MIDI in")
        self._buffers = []
        for _ in range(_BUFFER_COUNT):
            buffer = ctypes.create_string_buffer(_BUFFER_SIZE)
            header = _Header(data=ctypes.addressof(buffer), length=_BUFFER_SIZE)
            self._buffers.append((header, buffer))
            _winmm.midiInPrepareHeader(self._in, ctypes.byref(header), ctypes.sizeof(header))
            _winmm.midiInAddBuffer(self._in, ctypes.byref(header), ctypes.sizeof(header))
        self._by_address = {ctypes.addressof(h): (h, b) for h, b in self._buffers}
        _winmm.midiInStart(self._in)

    def _on_message(self, _handle, kind, _user, first, _second):
        now = time.perf_counter()
        if kind == _MIM_DATA:
            self.received.put((now, (first & 0xFF, (first >> 8) & 0xFF, (first >> 16) & 0xFF)))
        elif kind == _MIM_LONGDATA:
            header, buffer = self._by_address[first]
            self._sysex += buffer.raw[:header.recorded]
            if self._sysex.endswith(b"\xF7"):
                self.received.put((now, tuple(self._sysex)))
                self._sysex.clear()
            if not self._closing:
                _winmm.midiInAddBuffer(self._in, ctypes.byref(header), ctypes.sizeof(header))

    def send(self, message):
        if message[0] != 0xF0:
            packed = sum(byte << (8 * n) for n, byte in enumerate(message))
            _check(_winmm.midiOutShortMsg(self._out, packed), "Sending MIDI")
            return
        buffer = ctypes.create_string_buffer(bytes(message), len(message))
        header = _Header(data=ctypes.addressof(buffer), length=len(message), recorded=len(message))
        size = ctypes.sizeof(header)
        _check(_winmm.midiOutPrepareHeader(self._out, ctypes.byref(header), size), "Preparing SysEx")
        code = _winmm.midiOutLongMsg(self._out, ctypes.byref(header), size)
        while _winmm.midiOutUnprepareHeader(self._out, ctypes.byref(header), size) == 65:
            time.sleep(0.0005)  # 65: still sending
        _check(code, "Sending SysEx")
        time.sleep(0.002)  # the pacing Yamaha's own app uses

    def close(self):
        self._closing = True
        _winmm.midiInReset(self._in)
        for header, _ in self._buffers:
            _winmm.midiInUnprepareHeader(self._in, ctypes.byref(header), ctypes.sizeof(header))
        _winmm.midiInClose(self._in)
        _winmm.midiOutClose(self._out)


def run(job, port):
    """Run a job to the end on an open port and return its result."""
    from SeqtrakImporter.tasks import Runner

    runner = Runner(job, port.send)
    runner.start()
    while not runner.done:
        try:
            _, message = port.received.get(timeout=0.005)
            runner.receive(message)
        except queue.Empty:
            pass
        runner.tick()
    if runner.error:
        raise runner.error
    return runner.result
