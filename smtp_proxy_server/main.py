import logging
import multiprocessing
import signal
import sys
import time

from smtp_server import start_smtp_server
from imap_server import start_imap_server
from config import settings

_logger = logging.getLogger(__name__)
_logger.setLevel(logging.INFO)


def main() -> int:
    _logger.info(
        "Starting server proxy_url=%s smtp_port=%s imap_port=%s",
        settings.proxy_url, settings.port, settings.imap_port,
    )
    process_list = [
        multiprocessing.Process(target=start_smtp_server, name="smtp-server"),
        multiprocessing.Process(target=start_imap_server, name="imap-server"),
    ]
    stopping = False

    def _stop_children(signum=None, _frame=None):
        nonlocal stopping
        stopping = True
        for p in process_list:
            if p.is_alive():
                p.terminate()

    signal.signal(signal.SIGTERM, _stop_children)
    signal.signal(signal.SIGINT, _stop_children)

    try:
        for p in process_list:
            p.start()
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
