import pytest

from one_mail_agg.transport_retry import reset_proxy_bypass_for_tests


@pytest.fixture(autouse=True)
def _reset_proxy_bypass():
    reset_proxy_bypass_for_tests()
    yield
    reset_proxy_bypass_for_tests()
