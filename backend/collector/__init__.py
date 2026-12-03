"""Phase 1 collectors. Each one is fault-isolated: it returns a model and never raises."""

from .catalog import collect_catalog
from .pipeline import collect_raw_signals, compute_derived
from .storefront import collect_storefront

__all__ = ["collect_catalog", "collect_storefront", "collect_raw_signals", "compute_derived"]
