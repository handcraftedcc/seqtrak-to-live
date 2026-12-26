"""Runs a job written as a generator, without ever blocking the caller.

Live's main thread must not wait, so a job yields what it needs and is resumed
when that is ready:

    replies = yield Ask([address, ...])   # {address: data, or None if no reply}
    yield Send(message, ...)
    yield Sleep(seconds)
    ok = yield Until(predicate, timeout)  # False if it timed out
"""

import time
from collections import deque, namedtuple

from . import protocol

Sleep = namedtuple("Sleep", "seconds")
Until = namedtuple("Until", "predicate timeout")


class Ask:
    def __init__(self, addresses):
        self.addresses = list(addresses)


class Send:
    def __init__(self, *messages):
        self.messages = messages


class Runner:
    """Drives one job. Call `tick` often and `receive` for incoming SysEx."""

    # The unit occasionally drops a request, so silence is retried.
    WINDOW = 8
    TIMEOUT = 0.3
    TRIES = 5

    def __init__(self, job, send, clock=time.monotonic):
        self._job = job
        self._send = send
        self._clock = clock
        self._op = None
        self._deadline = 0.0
        self._queue = deque()
        self._in_flight = {}  # address -> [retry at, tries so far]
        self._replies = {}
        self._advancing = False
        self.done = False
        self.result = None
        self.error = None

    def start(self):
        self._advance(None)

    def receive(self, message):
        parsed = protocol.parse_reply(message)
        if parsed is None or parsed[0] not in self._in_flight:
            return
        address, data = parsed
        del self._in_flight[address]
        self._replies[address] = data
        self._continue_asking()

    def tick(self):
        if self.done or self._advancing:
            return
        op = self._op
        if isinstance(op, Ask):
            self._continue_asking()
        elif isinstance(op, Sleep):
            if self._clock() >= self._deadline:
                self._advance(None)
        elif isinstance(op, Until):
            try:
                ready = bool(op.predicate())
            except Exception as error:
                self._advance(None, error)
                return
            if ready or self._clock() >= self._deadline:
                self._advance(ready)

    def _continue_asking(self):
        try:
            self._pump_requests()
        except Exception as error:  # sending failed: let the job clean up
            self._advance(None, error)

    def _pump_requests(self):
        now = self._clock()
        for address, state in list(self._in_flight.items()):
            if now < state[0]:
                continue
            if state[1] >= self.TRIES:
                del self._in_flight[address]
                self._replies[address] = None
            else:
                state[0] = now + self.TIMEOUT
                state[1] += 1
                self._send(protocol.request(address))
        while self._queue and len(self._in_flight) < self.WINDOW:
            address = self._queue.popleft()
            self._in_flight[address] = [now + self.TIMEOUT, 1]
            self._send(protocol.request(address))
        if not self._queue and not self._in_flight:
            self._advance(self._replies)

    def _advance(self, value, error=None):
        self._advancing = True
        try:
            self._queue.clear()
            self._in_flight = {}
            while True:
                try:
                    if error is not None:
                        thrown, error = error, None
                        op = self._job.throw(thrown)
                    else:
                        op = self._job.send(value)
                except StopIteration as stop:
                    self.done, self.result = True, stop.value
                    return
                except Exception as failure:
                    self.done, self.error = True, failure
                    return
                value = None
                self._op = op
                if isinstance(op, Send):
                    try:
                        for message in op.messages:
                            self._send(message)
                    except Exception as failure:
                        error = failure
                    continue
                if isinstance(op, Ask):
                    if not op.addresses:
                        value = {}
                        continue
                    self._replies = {}
                    self._queue.extend(dict.fromkeys(op.addresses))
                    try:
                        self._pump_requests()
                    except Exception as failure:
                        self._queue.clear()
                        self._in_flight = {}
                        error = failure
                        continue
                    return
                seconds = op.seconds if isinstance(op, Sleep) else op.timeout
                self._deadline = self._clock() + seconds
                return
        finally:
            self._advancing = False
