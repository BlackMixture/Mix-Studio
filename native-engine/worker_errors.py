"""Public worker failures, without importing inference libraries or retrying jobs.

Raw allocation diagnostics belong in local stderr, not the protocol message.
An unqualified allocation failure must not be presented as proven GPU pressure.
"""
import errno
import re


GPU_MESSAGE = (
    "GPU memory (VRAM) ran out. Close GPU-heavy apps, reduce resolution or clip length, "
    "or try Low VRAM mode if enough system RAM is available."
)
HOST_MESSAGE = (
    "System memory (RAM or the page file) ran out. Close memory-heavy apps, reduce the workload, "
    "or use a smaller model. Low VRAM offloading can increase RAM use."
)
UNKNOWN_MEMORY_MESSAGE = (
    "Memory allocation failed; the engine did not identify GPU memory or system RAM. "
    "Close memory-heavy apps or reduce the workload. The desktop log has the diagnostic details."
)


def _text(error):
    try:
        return str(error)
    except Exception:
        return ""


def _chain(error):
    seen = set()
    for _ in range(6):
        if not isinstance(error, BaseException) or id(error) in seen:
            break
        seen.add(id(error))
        yield error
        error = error.__cause__ or (None if error.__suppress_context__ else error.__context__)


def _memory_kind(error):
    text = _text(error)[:16384].lower()
    # A Python/NumPy allocation failure or explicit CPU allocator diagnostic is
    # stronger evidence than a wrapper's incidental mention of CUDA/offloading.
    if isinstance(error, MemoryError):
        return "host"
    if isinstance(error, OSError) and (error.errno == errno.ENOMEM or getattr(error, "winerror", None) in (8, 14, 1455)):
        return "host"
    if re.search(r"(?:defaultcpuallocator|cpu allocator|cpuallocator).*(?:allocate|memory)", text, re.S):
        return "host"
    if re.search(r"paging file is too small|unable to allocate .+ for an array|mmap.*cannot allocate memory", text, re.S):
        return "host"
    if any(cls.__name__ == "OutOfMemoryError" and cls.__module__ in ("torch", "torch.cuda") for cls in type(error).__mro__):
        return "gpu"
    if re.search(r"(?:cuda|hip|mps).{0,160}out of memory", text, re.S):
        return "gpu"
    # Library resource-allocation statuses alone do not establish whether the
    # failed allocation was in host RAM or device VRAM.
    if "out of memory" in text or "cannot allocate memory" in text or re.search(r"(?:cublas|cudnn)_status_alloc_failed", text):
        return "unknown"
    return None


def public_error(error):
    """Return (code, message); explicit domain errors/cancellation are unchanged."""
    code = getattr(error, "code", None)
    if code:
        return code, _text(error)
    kinds = {_memory_kind(cause) for cause in _chain(error)}
    if "host" in kinds:
        return "host_out_of_memory", HOST_MESSAGE
    if "gpu" in kinds:
        return "out_of_memory", GPU_MESSAGE
    if "unknown" in kinds:
        return "memory_exhausted", UNKNOWN_MEMORY_MESSAGE
    return "native_error", _text(error) or "The native engine failed. Check the desktop log for details."
