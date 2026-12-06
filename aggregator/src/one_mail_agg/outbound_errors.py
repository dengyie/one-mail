"""Shared outbound error taxonomy across SMTP, OAuth/Graph, Agently, and queue workers."""
from __future__ import annotations


class OutboundUnsupported(RuntimeError):
    pass


class OutboundIdentityError(RuntimeError):
    """Terminal failure: account or credentials are misconfigured."""


class OutboundSendError(RuntimeError):
    """The provider rejected the send with a definite, non-retryable reason."""


class OutboundOutcomeUnknown(RuntimeError):
    """Send command was issued or expired ambiguously; reconcile before retry."""


class ReconcileError(RuntimeError):
    """Sent-folder reconciliation could not determine the outcome."""


class OutboundBatchError(RuntimeError):
    """One or more queues failed; result contains only acknowledged outcomes."""

    def __init__(self, failures: list[tuple[str, Exception]], result: dict):
        self.failures = tuple(failures)
        super().__init__(
            "outbound batch incomplete: "
            + "; ".join(f"{context}: {type(error).__name__}" for context, error in self.failures)
        )
        self.result = result
