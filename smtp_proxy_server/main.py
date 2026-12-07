import logging
import multiprocessing
import os
import signal
import sys
import time

from smtp_server import start_smtp_server
from imap_server import start_imap_server
from config import settings

_logger = logging.getLogger(__name__)
_logger.setLevel(logging.INFO)


def _terminate_children(process_list, parent_pid: int) -> bool:
    if os.getpid() != parent_pid:
        return False
    for p in process_list:
        if getattr(p, "_popen", None) is not None and p.is_alive():
            p.terminate()
    return True


def main() -> int:
    _logger.info(
        "Starting server proxy_url=%s smtp_port=%s imap_port=%s",
        settings.proxy_url, settings.port, settings.imap_port,
    )
    parent_pid = os.getpid()
    process_list = [
        multiprocessing.Process(target=start_smtp_server, name="smtp-server"),
        multiprocessing.Process(target=start_imap_server, name="imap-server"),
    ]
    stopping = False

    def _stop_children(signum=None, _frame=None):
        nonlocal stopping
        if not _terminate_children(process_list, parent_pid):
            return
        stopping = True

    try:
        for p in process_list:
            p.start()
        signal.signal(signal.SIGTERM, _stop_children)
        signal.signal(signal.SIGINT, _stop_children)
        exit_code = 0
        while not stopping:
            for p in process_list:
                if not p.is_alive():
                    _logger.error("Child process %s exited unexpectedly with code %s", p.name, p.exitcode)
                    exit_code = p.exitcode or 1
                    _stop_children()
                    break
            time.sleep(0.5)
        for p in process_list:
            p.join(timeout=5)
            if p.is_alive():
                p.kill()
                p.join(timeout=2)
        return exit_code
    except KeyboardInterrupt:
        _stop_children()
        for p in process_list:
            p.join(timeout=5)
        return 0


if __name__ == '__main__':
    sys.exit(main())
